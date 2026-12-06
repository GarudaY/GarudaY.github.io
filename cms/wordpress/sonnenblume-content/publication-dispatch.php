<?php
defined('ABSPATH') || exit;

/** Queue builds after, never during, a successful public content change. */
final class Sonnenblume_Publication_Dispatch {
    const HOOK = 'snb_dispatch_content_build';
    const GENERATION = 'snb_content_build_generation';
    const ATTEMPT = 'snb_content_build_attempt';
    const ENDPOINT = 'https://api.github.com/repos/GarudaY/GarudaY.github.io/actions/workflows/production-cms-manual.yml/dispatches';
    const MAX_ATTEMPTS = 5;

    private static function token() {
        if (!defined('SNB_CONTENT_BUILD_TOKEN') || wp_get_environment_type() !== 'production'
            || untrailingslashit(home_url('/')) !== 'https://sonnenblume-mg.com') {
            return '';
        }
        $token = SNB_CONTENT_BUILD_TOKEN;
        // Do not accept classic, account-wide PATs.
        return is_string($token) && preg_match('/\Agithub_pat_[a-zA-Z0-9_]{20,200}\z/D', $token) ? $token : '';
    }

    public static function enabled() {
        return static::token() !== '';
    }

    public static function register_status() {
        register_rest_route(Sonnenblume_Content::NS, '/publication/status', [
            'methods' => 'GET',
            'permission_callback' => fn() => current_user_can(Sonnenblume_Content::EDIT),
            'callback' => [static::class, 'status'],
        ]);
    }

    public static function status() {
        $status = 'disabled';
        if (static::enabled()) {
            $generation = get_option(static::GENERATION, '');
            $attempt = get_option(static::ATTEMPT, []);
            $status = !$generation ? 'idle' : (($attempt['generation'] ?? null) === $generation
                && in_array($attempt['status'] ?? '', ['accepted', 'retry', 'failed'], true)
                    ? $attempt['status'] : 'queued');
        }
        return new WP_REST_Response(['status' => $status], 200, ['Cache-Control' => 'private, no-store']);
    }

    private static function schedule($when) {
        $next = wp_next_scheduled(static::HOOK);
        if ($next !== false && $next <= $when) return;
        if ($next !== false) wp_unschedule_event($next, static::HOOK);
        wp_schedule_single_event($when, static::HOOK);
    }

    public static function queue() {
        if (!static::enabled()) return;
        update_option(static::GENERATION, wp_generate_uuid4(), false);
        static::schedule(time());
        // The build request is made by the separate WP-Cron process. Sites
        // with DISABLE_WP_CRON use their normal scheduled cron invocation.
        if (!defined('DISABLE_WP_CRON') || !DISABLE_WP_CRON) {
            if (false === has_action('shutdown', [static::class, 'wake_cron'])) {
                add_action('shutdown', [static::class, 'wake_cron']);
            }
        }
    }

    public static function wake_cron() {
        spawn_cron();
    }

    public static function dispatch() {
        $token = static::token();
        $generation = get_option(static::GENERATION, '');
        if (!$token || !is_string($generation) || !$generation) return;
        $previous = get_option(static::ATTEMPT, []);
        $attempt = ($previous['generation'] ?? null) === $generation ? (int) ($previous['attempt'] ?? 0) : 0;
        if (($previous['generation'] ?? null) === $generation
            && in_array($previous['status'] ?? '', ['accepted', 'failed'], true)) return;
        $result = wp_safe_remote_post(static::ENDPOINT, [
            'timeout' => 8, 'redirection' => 0, 'limit_response_size' => 4096,
            'headers' => [
                'Accept' => 'application/vnd.github+json',
                'Authorization' => 'Bearer ' . $token,
                'Content-Type' => 'application/json',
                'X-GitHub-Api-Version' => '2026-03-10',
            ],
            'body' => '{"ref":"source"}',
        ]);
        $code = is_wp_error($result) ? 0 : (int) wp_remote_retrieve_response_code($result);
        ++$attempt;
        $accepted = in_array($code, [200, 204], true);
        $retry = !$accepted && $attempt < static::MAX_ATTEMPTS
            && ($code === 0 || $code === 429 || ($code >= 500 && $code < 600));
        // Persist only coarse status, never the request, reply or token.
        update_option(static::ATTEMPT, [
            'generation' => $generation, 'attempt' => $attempt,
            'status' => $accepted ? 'accepted' : ($retry ? 'retry' : 'failed'),
        ], false);
        if (get_option(static::GENERATION, '') !== $generation) {
            static::schedule(time());
        } elseif ($retry) {
            static::schedule(time() + 60 * (2 ** ($attempt - 1)));
        }
    }
}
