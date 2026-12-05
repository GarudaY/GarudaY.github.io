<?php
/**
 * Plugin Name: SONNENBLUME Initial Editorial Transfer
 * Description: Temporary admin-only helper for importing a reviewed staging content bundle into an empty SONNENBLUME editor.
 * Version: 1.0.0
 * Requires at least: 6.5
 * Requires PHP: 8.2
 */

defined('ABSPATH') || exit;
require_once __DIR__ . '/transfer.php';

add_action('admin_menu', static function () {
    add_management_page(
        'SONNENBLUME — перенесення',
        'SONNENBLUME — перенесення',
        'manage_options',
        'snb-initial-transfer',
        static function () {
            if (!Sonnenblume_Initial_Transfer::can_manage()) wp_die('Forbidden', '', ['response' => 403]);
            echo '<div class="wrap"><h1>Початкове перенесення SONNENBLUME</h1>';
            echo '<p>Завантажте перевірений ZIP із публікаціями та введіть його SHA-256. Спочатку перевірте пакет. Інструмент не імпортує користувачів, чернетки, заявки чи пошту.</p>';
            echo '<form method="post" enctype="multipart/form-data" action="' . esc_url(admin_url('admin-post.php')) . '">';
            echo '<input type="hidden" name="action" value="snb_initial_transfer">';
            wp_nonce_field('snb_initial_transfer');
            echo '<p><label>ZIP <input name="bundle" type="file" accept=".zip" required></label></p>';
            echo '<p><label>SHA-256 <input name="checksum" type="text" size="66" pattern="[a-f0-9]{64}" required></label></p>';
            echo '<p><button class="button button-primary" name="mode" value="verify">Перевірити ZIP без змін</button></p>';
            echo '<p>Для імпорту також потрібні JSON-звіт резервної копії та доказ відновлення її бази (не сам SQL-дамп).</p>';
            echo '<p><label>backup-summary.json <input name="backup_summary" type="file" accept=".json"></label></p>';
            echo '<p><label>database-restore-proof.json <input name="restore_proof" type="file" accept=".json"></label></p>';
            echo '<p><label>Для імпорту введіть <code>sonnenblume-mg.com</code> <input name="confirm_domain" type="text" autocomplete="off"></label> ';
            echo '<button class="button" name="mode" value="apply">Імпортувати у порожній редактор</button></p>';
            echo '</form></div>';
        }
    );
});

add_action('admin_post_snb_initial_transfer', static function () {
    if (!Sonnenblume_Initial_Transfer::can_manage()) wp_die('Forbidden', '', ['response' => 403]);
    check_admin_referer('snb_initial_transfer');
    nocache_headers();
    $file = $_FILES['bundle'] ?? [];
    $path = $file['tmp_name'] ?? '';
    $checksum = $_POST['checksum'] ?? '';
    $mode = $_POST['mode'] ?? '';
    if (!is_string($path) || !is_uploaded_file($path) || ($file['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK
        || !is_string($checksum) || !in_array($mode, ['verify', 'apply'], true)) {
        wp_die('Потрібні ZIP, контрольна сума та дія.', '', ['response' => 400, 'back_link' => true]);
    }
    if ($mode === 'apply' && ($_POST['confirm_domain'] ?? '') !== 'sonnenblume-mg.com') {
        wp_die('Не підтверджено домен імпорту.', '', ['response' => 400, 'back_link' => true]);
    }
    try {
        $read = static function (string $key): array {
            $upload = $_FILES[$key] ?? [];
            $name = $upload['tmp_name'] ?? null;
            if (!is_string($name) || !is_uploaded_file($name) || ($upload['error'] ?? null) !== UPLOAD_ERR_OK || filesize($name) > 16000) {
                throw new Sonnenblume_Transfer_Error('Потрібні обидва невеликі JSON-звіти про резервну копію.');
            }
            try {
                $data = json_decode((string) file_get_contents($name), true, 16, JSON_THROW_ON_ERROR);
            } catch (JsonException) {
                $data = null;
            }
            if (!is_array($data)) throw new Sonnenblume_Transfer_Error('Звіт резервної копії не є правильним JSON.');
            return $data;
        };
        $recovery = $mode === 'apply' ? [$read('backup_summary'), $read('restore_proof')] : null;
        $result = Sonnenblume_Initial_Transfer::run($path, $checksum, $mode === 'apply', $recovery);
    } catch (Throwable $failure) {
        $message = $failure instanceof Sonnenblume_Transfer_Error ? $failure->getMessage() : 'Неочікувана помилка перенесення.';
        wp_die(esc_html($message), '', ['response' => 409, 'back_link' => true]);
    }
    $title = $mode === 'apply' ? 'Публікації перенесено' : 'Пакет перевірено, змін немає';
    wp_die(
        '<h1>' . esc_html($title) . '</h1><p>' . esc_html(sprintf(
            'Записів: %d. Зображень: %d. Контрольна сума: %s.',
            array_sum($result['counts']), $result['assets'], $result['sha256']
        )) . '</p>',
        '', ['response' => 200, 'back_link' => true]
    );
});
