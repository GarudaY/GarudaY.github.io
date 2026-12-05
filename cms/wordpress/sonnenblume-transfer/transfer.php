<?php

defined('ABSPATH') || exit;

final class Sonnenblume_Transfer_Error extends RuntimeException {}

final class Sonnenblume_Initial_Transfer {
    private const SOURCE = 'https://staging.sonnenblume-mg.com';
    private const TARGET = 'https://sonnenblume-mg.com';
    private const ROUTES = ['news' => 'updates', 'people' => 'people', 'courses' => 'courses',
        'events' => 'events', 'volunteer' => 'volunteer', 'partners' => 'partners'];
    private const MAX_ARCHIVE = 24 * 1024 * 1024;
    private const MAX_ASSET = 5 * 1024 * 1024;

    public static function can_manage(): bool {
        return current_user_can('manage_options') && current_user_can('activate_plugins');
    }

    private static function require(bool $pass, string $message): void {
        if (!$pass) throw new Sonnenblume_Transfer_Error($message);
    }

    private static function api(string $method, string $route, int $status, ?array $payload = null): array {
        $request = new WP_REST_Request($method, '/sonnenblume/v1/' . $route);
        if ($payload !== null) {
            $request->set_header('Content-Type', 'application/json');
            $request->set_body(wp_json_encode($payload));
        }
        $response = rest_do_request($request);
        self::require($response->get_status() === $status, 'Редактор відхилив запит у розділі ' . explode('/', $route)[0] . '.');
        return $response->get_data();
    }

    private static function verify_target(): void {
        // A loopback-only CLI exception is used by the disposable WordPress rehearsal.
        $local = PHP_SAPI === 'cli' && wp_get_environment_type() === 'local' && home_url() === 'http://127.0.0.1';
        self::require(home_url() === self::TARGET || $local, 'Домен не відповідає цільовому WordPress.');
        self::require(self::can_manage(), 'Потрібні права адміністратора WordPress.');
        self::require(class_exists('Sonnenblume_Content') && version_compare(Sonnenblume_Content::VERSION, '0.7.6', '>='), 'Потрібен активний редактор SONNENBLUME 0.7.6 або новіший.');
    }

    private static function verify_empty(): void {
        global $wpdb;
        $count = $wpdb->get_var("SELECT COUNT(*) FROM {$wpdb->posts} WHERE post_type IN ('snb_update','snb_person','snb_course','snb_event','snb_volunteer','snb_partner')");
        self::require($count !== null && (int) $count === 0, 'У редакторі вже є записи. Інструмент нічого не перезаписує.');
    }

    public static function check_recovery(array $summary, array $restore, int $now): void {
        $captured = is_string($summary['completedAt'] ?? null) ? strtotime($summary['completedAt']) : false;
        $verified = is_string($restore['verifiedAt'] ?? null) ? strtotime($restore['verifiedAt']) : false;
        $database = $summary['database'] ?? null;
        $sha = $summary['databaseSha256'] ?? null;
        $tables = $summary['databaseTables'] ?? null;
        self::require($captured !== false && $captured <= $now && $now - $captured <= DAY_IN_SECONDS
            && $verified !== false && $verified >= $captured && $verified <= $now
            && ($summary['schema'] ?? null) === 1 && is_int($summary['files'] ?? null) && $summary['files'] > 0
            && is_string($database) && preg_match('/^database-\d{4}-\d{2}-\d{2}\.sql\.gz$/D', $database) === 1
            && is_string($sha) && preg_match('/^[a-f0-9]{64}$/D', $sha) === 1
            && is_int($tables) && $tables > 0 && ($restore['sourceDatabase'] ?? null) === $database
            && ($restore['sha256'] ?? null) === $sha && ($restore['tablesRestored'] ?? null) === $tables
            && ($restore['tablesPassedCheck'] ?? null) === $tables && ($restore['nonemptyCoreTables'] ?? null) === 5
            && ($restore['canonicalOptionsMatched'] ?? null) === 2
            && ($restore['isolation'] ?? null) === 'private Windows named pipe, TCP and events disabled'
            && ($restore['serverStopped'] ?? null) === true && ($restore['applicationRun'] ?? null) === false
            && ($restore['mailSent'] ?? null) === false, 'Резервна копія прострочена або не підтверджено відновлення саме цієї бази.');
    }

    private static function read_bundle(ZipArchive $zip): array {
        self::require($zip->numFiles > 1 && $zip->numFiles <= 201, 'Неочікувана кількість файлів у ZIP.');
        $entry = $zip->statName('public-editorial-transfer.json');
        self::require(is_array($entry) && $entry['size'] <= 1024 * 1024, 'Не знайдено маніфест пакета.');
        $raw = $zip->getFromName('public-editorial-transfer.json', 1024 * 1024 + 1);
        try {
            $manifest = json_decode((string) $raw, true, 64, JSON_THROW_ON_ERROR);
        } catch (JsonException) {
            throw new Sonnenblume_Transfer_Error('Маніфест ZIP не є правильним JSON.');
        }
        self::require(is_array($manifest) && ($manifest['schema'] ?? null) === 1
            && ($manifest['source'] ?? null) === self::SOURCE && ($manifest['intendedTarget'] ?? null) === self::TARGET
            && ($manifest['operationalDataIncluded'] ?? null) === false && ($manifest['draftsOrHistoryIncluded'] ?? null) === false
            && is_bool($manifest['partnersInitialized'] ?? null), 'Маніфест не відповідає області перенесення.');
        self::require(is_array($manifest['assets'] ?? null) && array_is_list($manifest['assets'])
            && is_array($manifest['counts'] ?? null) && is_array($manifest['collections'] ?? null)
            && count($manifest['collections']) === count(self::ROUTES) && count($manifest['counts']) === count(self::ROUTES),
            'У маніфесті відсутні розділи або зображення.');
        $files = ['public-editorial-transfer.json' => true];
        $used = [];
        $size = (int) $entry['size'];
        foreach ($manifest['assets'] as $asset) {
            $name = $asset['name'] ?? '';
            $digest = $asset['sha256'] ?? '';
            $bytes = $asset['bytes'] ?? null;
            self::require(is_string($name) && preg_match('/^[a-f0-9]{64}\.webp$/D', $name) === 1
                && is_string($digest) && preg_match('/^[a-f0-9]{64}$/D', $digest) === 1
                && is_int($bytes) && $bytes > 0 && $bytes <= self::MAX_ASSET, 'Некоректний опис зображення.');
            $member = 'media/' . $name;
            $stat = $zip->statName($member);
            self::require(!isset($files[$member]) && is_array($stat) && $stat['size'] === $bytes, 'Некоректний файл зображення у ZIP.');
            $files[$member] = true;
            $size += $bytes;
            self::require($size <= self::MAX_ARCHIVE, 'Розпаковані дані перевищують дозволений розмір.');
            $content = $zip->getFromName($member, $bytes + 1);
            $meta = is_string($content) ? @getimagesizefromstring($content) : false;
            self::require(is_string($content) && strlen($content) === $bytes && hash_equals($digest, hash('sha256', $content))
                && $meta && $meta['mime'] === 'image/webp', 'Зображення не пройшло перевірку формату або SHA-256.');
        }
        $inventory = [];
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $name = $zip->getNameIndex($i);
            self::require(is_string($name) && isset($files[$name]) && !isset($inventory[$name]), 'ZIP містить сторонні або повторні файли.');
            $inventory[$name] = true;
        }
        self::require(count($inventory) === count($files), 'Не всі файли ZIP наявні.');
        $media = static function ($value) use ($files, &$used): void {
            if ($value === null) return;
            $asset = $value['asset'] ?? null;
            self::require(is_string($asset) && isset($files['media/' . $asset])
                && is_string($value['alt']['uk'] ?? null) && is_string($value['alt']['de'] ?? null)
                && is_int($value['focus'] ?? null) && $value['focus'] >= 0 && $value['focus'] <= 100,
                'Посилання на зображення або його опис некоректні.');
            $used[$asset] = true;
        };
        foreach (array_keys(self::ROUTES) as $collection) {
            $items = $manifest['collections'][$collection] ?? null;
            self::require(is_array($items) && array_is_list($items) && count($items) <= 200
                && count($items) === ($manifest['counts'][$collection] ?? null), 'Кількість записів не відповідає маніфесту.');
            $seen = [];
            foreach ($items as $item) {
                $id = $item['sourcePublicId'] ?? null;
                self::require(($collection === 'news' ? is_int($id) && $id > 0 : is_string($id) && preg_match('/^[a-z0-9]+(?:-[a-z0-9]+)*$/D', $id) === 1)
                    && !isset($seen[$id]) && is_array($item['data'] ?? null), 'Некоректний або повторний ID запису.');
                $seen[$id] = true;
                foreach (['createdAt', 'publishedAt'] as $stamp) {
                    $value = $item[$stamp] ?? null;
                    self::require(is_string($value) && preg_match('/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/D', $value) === 1
                        && strtotime($value) !== false, 'Некоректна дата публікації.');
                }
                $media($item['data']['image'] ?? null);
                $gallery = $item['data']['gallery'] ?? [];
                self::require(is_array($gallery) && array_is_list($gallery) && count($gallery) <= 12, 'Некоректна галерея.');
                foreach ($gallery as $image) $media($image);
            }
        }
        self::require(count($used) === count($manifest['assets']), 'ZIP містить зображення, не пов’язані з публікаціями.');
        return $manifest;
    }

    private static function touch_dates(int $id, array $entry): void {
        $raw = get_post_meta($id, Sonnenblume_Content::META, true);
        $state = json_decode($raw, true, 32, JSON_THROW_ON_ERROR);
        self::require($state['workflow'] === 'published' && !$state['archived'], 'Дати застосовуються лише до щойно опублікованого запису.');
        $state['createdAt'] = $entry['createdAt'];
        $state['publishedAt'] = $entry['publishedAt'];
        $updated = wp_json_encode($state, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        self::require(is_string($updated) && ($updated === $raw
            || (bool) update_post_meta($id, Sonnenblume_Content::META, wp_slash($updated), $raw)), 'Не вдалося зберегти початкові дати.');
    }

    private static function apply(ZipArchive $zip, array $manifest): void {
        global $wpdb;
        $lock = 'snb-initial-transfer-' . substr(hash('sha256', DB_NAME . ':' . $wpdb->prefix), 0, 24);
        $acquired = $wpdb->get_var($wpdb->prepare('SELECT GET_LOCK(%s,0)', $lock));
        self::require((int) $acquired === 1, 'Неможливо отримати блокування перенесення.');
        $posts = [];
        $mediaIds = [];
        $uploads = [];
        $prior = get_option('snb_partners_initialized', null);
        $partnerChanged = false;
        $types = ['snb_update', 'snb_person', 'snb_course', 'snb_event', 'snb_volunteer', 'snb_partner'];
        $track = static function (int $id, WP_Post $post, bool $update) use (&$posts, $types): void {
            if (!$update && in_array($post->post_type, $types, true)) $posts[$id] = $id;
        };
        try {
            self::verify_empty();
            add_action('wp_after_insert_post', $track, 10, 3);
            foreach ($manifest['assets'] as $asset) {
                $bytes = $zip->getFromName('media/' . $asset['name'], $asset['bytes'] + 1);
                self::require(is_string($bytes) && hash_equals($asset['sha256'], hash('sha256', $bytes)), 'Файл ZIP змінився під час імпорту.');
                $size = getimagesizefromstring($bytes);
                $uploaded = wp_upload_bits('snb-release-' . $asset['name'], null, $bytes);
                self::require(empty($uploaded['error']), 'WordPress не прийняв зображення.');
                $uploads[] = $uploaded['file'];
                self::require(hash_file('sha256', $uploaded['file']) === $asset['sha256'], 'Завантажене зображення відрізняється від пакета.');
                $id = wp_insert_attachment(['post_mime_type' => 'image/webp',
                    'post_title' => 'SONNENBLUME editorial image', 'post_status' => 'inherit'], $uploaded['file'], 0, true);
                self::require(is_int($id) && $id > 0, 'Не вдалося створити запис медіатеки.');
                $mediaIds[$asset['name']] = $id;
                wp_update_attachment_metadata($id, ['width' => $size[0], 'height' => $size[1], 'sizes' => []]);
            }
            $image_fields = static function (?array $row) use ($mediaIds): array {
                return $row === null ? ['imageId' => 0, 'imageAlt' => ['uk' => '', 'de' => ''], 'imageFocus' => 50] :
                    ['imageId' => $mediaIds[$row['asset']], 'imageAlt' => $row['alt'], 'imageFocus' => $row['focus']];
            };
            $prepare = static function (array $data) use ($image_fields): array {
                if (array_key_exists('image', $data)) $data = array_merge($data, $image_fields($data['image']));
                unset($data['image']);
                if (isset($data['gallery'])) $data['gallery'] = array_map($image_fields, $data['gallery']);
                return $data;
            };
            $map = [];
            // Seed every address before publishing, so mutually related courses can be linked.
            foreach (self::ROUTES as $name => $route) {
                foreach ($manifest['collections'][$name] as $entry) {
                    $new = self::api('POST', $route, 201, ['action' => 'save', 'data' => $prepare($entry['data'])]);
                    $posts[$new['id']] = $new['id'];
                    $map[$name][$entry['sourcePublicId']] = [$new['id'], $new['revision']];
                }
            }
            foreach (self::ROUTES as $name => $route) {
                foreach ($manifest['collections'][$name] as $entry) {
                    [$id, $revision] = $map[$name][$entry['sourcePublicId']];
                    self::api('POST', $route . '/' . $id, 200, [
                        'action' => 'publish', 'revision' => $revision, 'data' => $prepare($entry['data']),
                    ]);
                    self::touch_dates($id, $entry);
                }
            }
            if ($manifest['partnersInitialized']) {
                $partnerChanged = true;
                self::api('POST', 'partners/activate', 200, []);
            }
            self::verify_feeds($manifest, $map);
        } catch (Throwable $failure) {
            $rollback = true;
            foreach (array_reverse($posts) as $id) {
                if (!wp_delete_post($id, true)) $rollback = false;
            }
            foreach (array_reverse($mediaIds) as $id) {
                if (!wp_delete_attachment($id, true)) $rollback = false;
            }
            foreach ($uploads as $file) {
                if (is_file($file)) wp_delete_file($file);
                if (is_file($file)) $rollback = false;
            }
            if ($partnerChanged) {
                if ($prior === null) delete_option('snb_partners_initialized');
                else update_option('snb_partners_initialized', $prior, false);
                if (get_option('snb_partners_initialized', null) !== $prior) $rollback = false;
            }
            self::require($rollback, 'Відкат імпорту не завершено. Не повторюйте імпорт; перевірте приватну резервну копію.');
            throw $failure;
        } finally {
            remove_action('wp_after_insert_post', $track, 10);
            $wpdb->get_var($wpdb->prepare('SELECT RELEASE_LOCK(%s)', $lock));
        }
    }

    private static function verify_media($value, $expected): bool {
        return $expected === null ? $value === null :
            is_array($value) && str_ends_with($value['url'] ?? '', '/' . 'snb-release-' . $expected['asset'])
            && ($value['alt'] ?? null) === $expected['alt'] && ($value['focus'] ?? null) === $expected['focus'];
    }

    private static function verify_feeds(array $manifest, array $map): void {
        $teacher_courses = [];
        foreach ($manifest['collections']['courses'] as $entry) {
            foreach ($entry['data']['teacherIds'] as $teacher) $teacher_courses[$teacher][] = $entry['sourcePublicId'];
        }
        foreach (self::ROUTES as $name => $route) {
            $feed = self::api('GET', $route . '/public', 200);
            $items = array_column($feed['items'], null, 'id');
            self::require(count($items) === $manifest['counts'][$name], 'Опублікована кількість записів не збігається: ' . $route . '.');
            foreach ($manifest['collections'][$name] as $entry) {
                $key = $name === 'news' ? $map[$name][$entry['sourcePublicId']][0] : $entry['sourcePublicId'];
                $value = $items[$key] ?? null;
                self::require(is_array($value), 'Запис не з’явився у відкритому розділі: ' . $route . '.');
                foreach ($entry['data'] as $field => $expected) {
                    if ($field === 'image') {
                        self::require(self::verify_media($value[$field] ?? null, $expected), 'Опубліковане зображення не збігається.');
                    } elseif ($field === 'gallery') {
                        self::require(count($value['gallery']) === count($expected), 'Галерея не збігається.');
                        foreach ($expected as $i => $item) self::require(self::verify_media($value['gallery'][$i], $item), 'Фото галереї не збігається.');
                    } elseif ($field === 'publicationPermission' || ($field === 'slug' && in_array($name, ['volunteer', 'partners'], true))) {
                        $id = $map[$name][$entry['sourcePublicId']][0];
                        $native = json_decode(get_post_meta($id, Sonnenblume_Content::META, true), true, 32, JSON_THROW_ON_ERROR);
                        self::require($native['live'][$field] === $expected, 'Стан редактора не збігається.');
                    } elseif ($name === 'events' && in_array($field, ['endsAt', 'archiveType', 'organizerName', 'timeLabel', 'dateLabel'], true)
                        && !isset($value[$field])) {
                        self::require(in_array($expected, ['', null, ['uk' => '', 'de' => '']], true), 'Дані події не збігаються.');
                    } else {
                        self::require(array_key_exists($field, $value) && $value[$field] === $expected, 'Опублікований запис не збігається: ' . $route . '.');
                    }
                }
                if ($name === 'news') self::require($value['publishedAt'] === $entry['publishedAt'], 'Дата новини не збігається.');
                if ($name === 'people') {
                    $related = $teacher_courses[$entry['sourcePublicId']] ?? [];
                    sort($related, SORT_STRING);
                    self::require($value['relatedCourseIds'] === $related, 'Зв’язки викладача з курсами не збігаються.');
                }
                if (in_array($name, ['people', 'courses', 'events'], true)) {
                    self::require($value['updatedAt'] === $entry['publishedAt'] && $value['createdAt'] === $entry['createdAt'], 'Початкові дати не збігаються.');
                }
            }
            if ($name === 'partners') self::require($feed['initialized'] === $manifest['partnersInitialized'], 'Стан розділу партнерів не збігається.');
        }
    }

    public static function run(string $path, string $checksum, bool $apply, ?array $recovery = null): array {
        self::verify_target();
        self::verify_empty();
        if ($apply && home_url() === self::TARGET) {
            self::require(is_array($recovery[0] ?? null) && is_array($recovery[1] ?? null), 'Потрібно підтвердити свіжий backup та відновлення бази.');
            self::check_recovery($recovery[0], $recovery[1], time());
        }
        self::require(class_exists('ZipArchive') && is_file($path) && filesize($path) <= self::MAX_ARCHIVE
            && preg_match('/^[a-f0-9]{64}$/D', $checksum) === 1 && hash_equals($checksum, (string) hash_file('sha256', $path)),
            'Потрібні ZIP і правильна контрольна сума SHA-256.');
        $zip = new ZipArchive();
        self::require($zip->open($path, ZipArchive::RDONLY) === true, 'Не вдалося прочитати ZIP.');
        try {
            $manifest = self::read_bundle($zip);
            if ($apply) self::apply($zip, $manifest);
            return ['counts' => $manifest['counts'], 'assets' => count($manifest['assets']), 'sha256' => $checksum, 'applied' => $apply];
        } finally {
            $zip->close();
        }
    }
}
