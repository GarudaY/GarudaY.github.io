<?php
namespace PHPMailer\PHPMailer {
    // Transport double: records the envelope and configuration without opening sockets.
    #[\AllowDynamicProperties]
    class PHPMailer {
        const ENCRYPTION_SMTPS = 'ssl';
        const ENCRYPTION_STARTTLS = 'tls';
        public static $instances = [];
        public static $fail = false;
        public function __construct($exceptions) { self::$instances[] = $this; }
        public function isSMTP() { $this->transport = 'smtp'; }
        public function isHTML($html) { $this->html = $html; }
        public function setFrom($address, $name) { $this->from = $address; }
        public function addAddress($address) { $this->target = $address; }
        public function addReplyTo($address, $name) { $this->reply = [$address, $name]; }
        public function send() {
            if (self::$fail) throw new \RuntimeException('private SMTP diagnostic');
            return true;
        }
    }
}

namespace {
    use PHPMailer\PHPMailer\PHPMailer;

    define('ABSPATH', '/disposable-snb-mail-test/');
    $virtual = '/wordpress/wp-content/plugins/sonnenblume-content/operations-mail.php';
    require is_file($virtual) ? $virtual : __DIR__ . '/../sonnenblume-content/operations-mail.php';
    $environment = 'production';
    $site = 'https://sonnenblume-mg.com/';
    $legacy = [];
    $checks = [];
    function wp_get_environment_type() { return $GLOBALS['environment']; }
    function home_url($path) { return $GLOBALS['site']; }
    function wp_parse_url($url, $component = -1) { return parse_url($url, $component); }
    function is_email($input) { return filter_var($input, FILTER_VALIDATE_EMAIL); }
    function wp_mail($to, $subject, $body, $headers) {
        $GLOBALS['legacy'][] = [$to, $subject, $body, $headers];
        return true;
    }
    function snb_check_mail($ok, $check) {
        if (!$ok) throw new \RuntimeException($check);
        $GLOBALS['checks'][] = $check;
    }
    $notice = 'Website request MSG-OFFLINE';
    $target = 'kontakt@sonnenblume-mg.com';
    $reply = 'local@example.invalid';
    $config = [
        'host' => 'example-host.kasserver.com',
        'port' => 465,
        'username' => 'wordpress@sonnenblume-mg.com',
        'password' => 'fixture-only-not-a-real-password',
    ];
    try {
        snb_check_mail(Sonnenblume_Operations_Mail::send($target, $notice, 'Fixture only', $reply, 'Local QA')
            && count($legacy) === 1 && count(PHPMailer::$instances) === 0, 'unconfigured mail keeps native WordPress transport');
        snb_check_mail(Sonnenblume_Operations_Mail::valid_configuration($config), 'valid protected SSL SMTP configuration');
        snb_check_mail(Sonnenblume_Operations_Mail::valid_configuration(array_replace($config, ['port' => 587])), 'valid STARTTLS configuration');
        foreach ([
            ['host' => 'other.example.invalid'], ['host' => 'tls://example-host.kasserver.com'],
            ['host' => "example-host.kasserver.com\r\n"], ['port' => 25], ['port' => '465'],
            ['username' => 'wrong@example.invalid'], ['username' => 'wordpress@evilsonnenblume-mg.com'],
            ['password' => ''], ['password' => false],
        ] as $invalid) {
            if (Sonnenblume_Operations_Mail::valid_configuration(array_replace($config, $invalid))) {
                throw new \RuntimeException('Unsafe SMTP configuration accepted');
            }
        }
        snb_check_mail(true, 'the authenticated transport rejects foreign, plaintext and incomplete settings');
        define('SNB_OPERATIONS_SMTP', $config);
        $environment = 'staging';
        snb_check_mail(!Sonnenblume_Operations_Mail::send($target, $notice, '', $reply, 'QA')
            && count(PHPMailer::$instances) === 0 && count($legacy) === 1,
            'staging never attempts authenticated delivery even when given production secrets');
        $environment = 'production';
        $site = 'https://staging.sonnenblume-mg.com/';
        snb_check_mail(!Sonnenblume_Operations_Mail::send($target, $notice, '', $reply, 'QA')
            && count(PHPMailer::$instances) === 0, 'dedicated mail also requires the production domain');
        $site = 'https://sonnenblume-mg.com/';
        snb_check_mail(!Sonnenblume_Operations_Mail::send('unapproved@example.invalid', $notice, '', $reply, 'QA')
            && count(PHPMailer::$instances) === 0, 'recipient allowlist prevents mailing other addresses');
        foreach ([$target, 'kurse@sonnenblume-mg.com', 'vorstand@sonnenblume-mg.com'] as $authorized) {
            snb_check_mail(Sonnenblume_Operations_Mail::send($authorized, $notice, 'Only plain text', $reply, 'Local QA'), 'authorized queue has a dedicated SMTP envelope: ' . $authorized);
            $mailer = PHPMailer::$instances[array_key_last(PHPMailer::$instances)];
            if ($mailer->target !== $authorized || $mailer->from !== $config['username'] || $mailer->reply !== [$reply, 'Local QA']) {
                throw new \RuntimeException('Incorrect delivery envelope');
            }
        }
        snb_check_mail($mailer->transport === 'smtp' && $mailer->SMTPAuth && $mailer->Port === 465
            && $mailer->SMTPSecure === 'ssl' && $mailer->SMTPDebug === 0 && !$mailer->html
            && $mailer->SMTPOptions['ssl'] === ['verify_peer' => true, 'verify_peer_name' => true, 'allow_self_signed' => false],
            'each message uses authenticated encrypted SMTP with certificate checks and no debug output');
        snb_check_mail(count(PHPMailer::$instances) === 3 && count($legacy) === 1,
            'a new isolated mailer for every message leaves WordPress global mail untouched');
        PHPMailer::$fail = true;
        snb_check_mail(!Sonnenblume_Operations_Mail::send($target, $notice, '', $reply, 'QA')
            && count($legacy) === 1, 'SMTP failures do not leak diagnostics or retry through native mail');
        echo json_encode(['checks' => $checks]);
    } catch (\Throwable $error) {
        echo json_encode(['error' => $error->getMessage(), 'checks' => $checks]);
        exit(1);
    }
}
