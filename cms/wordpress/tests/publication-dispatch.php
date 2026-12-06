<?php
// Executed inside a disposable WordPress Playground with mocked outbound HTTP.
define('SNB_CONTENT_BUILD_TOKEN', 'github_pat_fixture_never_a_live_token_123456789');
require '/wordpress/wp-load.php';

$checks = [];
$live = false;
$requests = [];
$statuses = [];
$concurrent = false;
$hook = Sonnenblume_Publication_Dispatch::HOOK;
$assert = static function ($condition, $description) use (&$checks) {
    if (!$condition) throw new RuntimeException($description);
    $checks[] = $description;
};
$label = static fn() => get_option(Sonnenblume_Publication_Dispatch::GENERATION, '');
$state = static fn() => get_option(Sonnenblume_Publication_Dispatch::ATTEMPT, []);
$home = static function ($url) use (&$live) { return $live ? 'https://sonnenblume-mg.com/' : $url; };
$mock = static function ($response, $args, $url) use (&$requests, &$statuses, &$concurrent) {
    if ($url !== Sonnenblume_Publication_Dispatch::ENDPOINT) return new WP_Error('fixture_no_http', 'Live HTTP is forbidden in this test.');
    $requests[] = ['body' => $args['body'], 'redirects' => $args['redirection']];
    if ($concurrent) {
        $concurrent = false;
        Sonnenblume_Publication_Dispatch::queue();
    }
    return ['response' => ['code' => array_shift($statuses) ?? 204]];
};
add_filter('home_url', $home);
add_filter('pre_http_request', $mock, 10, 3);
$tick = static function () use ($hook) {
    wp_clear_scheduled_hook($hook);
    do_action($hook);
};
try {
    Sonnenblume_Publication_Dispatch::queue();
    $assert($label() === '' && wp_next_scheduled($hook) === false, 'staging and loopback cannot queue a production build');

    $live = true;
    $assert(Sonnenblume_Publication_Dispatch::enabled(), 'production dispatch is opt-in with a scoped token');
    wp_set_current_user(0);
    $probe = new WP_REST_Request('GET', '/sonnenblume/v1/publication/status');
    $assert(rest_do_request($probe)->get_status() === 401, 'dispatch state requires an authenticated editorial role');
    $editor = wp_insert_user(['user_login' => 'dispatch-fixture-editor', 'user_pass' => bin2hex(random_bytes(16)), 'role' => 'snb_editor']);
    if (!is_int($editor)) throw new RuntimeException('fixture editor creation failed');
    wp_set_current_user($editor);
    $rest = static function ($path, $body) {
        $request = new WP_REST_Request('POST', '/sonnenblume/v1/' . $path);
        $request->set_header('Content-Type', 'application/json');
        $request->set_body(wp_json_encode($body));
        return rest_do_request($request);
    };
    $item = [
        'title' => ['uk' => 'Тест', 'de' => 'Test'],
        'text' => ['uk' => 'Тест', 'de' => 'Test'],
        'status' => ['uk' => 'Тест', 'de' => 'Test'],
        'icon' => 'handshake', 'order' => 999,
    ];
    $draft = $rest('updates', ['action' => 'save', 'data' => $item]);
    $assert($draft->get_status() === 201 && $label() === '', 'draft persistence does not request a production build');
    $endpoint = 'updates/' . $draft->get_data()['id'];
    $conflict = $rest($endpoint, ['action' => 'publish', 'data' => $item, 'revision' => 1000]);
    $assert($conflict->get_status() === 409 && $label() === '', 'a rejected WordPress publication does not request a build');
    $published = $rest($endpoint, ['action' => 'publish', 'data' => $item, 'revision' => $draft->get_data()['revision']]);
    $first = $label();
    $assert($published->get_status() === 200 && $first && !$requests && wp_next_scheduled($hook), 'successful publication queues a build without outbound HTTP in the editor request');
    $assert(rest_do_request($probe)->get_data() === ['status' => 'queued'], 'editors see only coarse queue status');
    $archived = $rest($endpoint, ['action' => 'archive', 'revision' => $published->get_data()['revision']]);
    $assert($archived->get_status() === 200 && $label() !== $first && !$requests, 'archiving published material queues the newest snapshot');
    $tick();
    $tick();
    $assert(count($requests) === 1 && $requests[0] === ['body' => '{"ref":"source"}', 'redirects' => 0]
        && $state()['status'] === 'accepted', 'coalesced dispatch uses only the fixed workflow and cannot forward its token');

    Sonnenblume_Publication_Dispatch::queue();
    $statuses = [503, 429, 200];
    $tick();
    $assert($state()['status'] === 'retry' && wp_next_scheduled($hook) >= time() + 55, 'temporary GitHub failure is retried in the background');
    $tick();
    $assert($state()['status'] === 'retry' && wp_next_scheduled($hook) >= time() + 115, 'retry delays increase');
    $tick();
    $assert($state()['status'] === 'accepted' && !wp_next_scheduled($hook), 'accepted retries stop rescheduling');

    Sonnenblume_Publication_Dispatch::queue();
    $concurrent = true;
    $tick();
    $assert($label() !== $state()['generation'] && wp_next_scheduled($hook), 'a publication during dispatch is not lost');
    $tick();
    $assert($label() === $state()['generation'] && $state()['status'] === 'accepted', 'the newer queued publication is dispatched');

    Sonnenblume_Publication_Dispatch::queue();
    $statuses = [401];
    $tick();
    $assert($state()['status'] === 'failed' && !wp_next_scheduled($hook), 'unusable credentials do not trigger repeated requests');
    echo wp_json_encode(['checks' => $checks]);
} catch (Throwable $error) {
    echo wp_json_encode(['checks' => $checks, 'error' => $error->getMessage()]);
} finally {
    wp_clear_scheduled_hook($hook);
    remove_action('shutdown', [Sonnenblume_Publication_Dispatch::class, 'wake_cron']);
    remove_filter('home_url', $home);
    remove_filter('pre_http_request', $mock, 10);
}
