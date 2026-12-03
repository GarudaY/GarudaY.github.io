<?php
defined('ABSPATH') || exit;

/** Transport for the association's form notifications only; does not hook wp_mail(). */
final class Sonnenblume_Operations_Mail {
    public static function send($target, $subject, $body, $reply_email, $reply_name) {
        try {
            if (!defined('SNB_OPERATIONS_SMTP')) {
                return (bool) wp_mail($target, $subject, $body, [
                    'Content-Type: text/plain; charset=UTF-8',
                    'Reply-To: ' . $reply_name . ' <' . $reply_email . '>',
                ]);
            }

            // Both conditions are required, so copied production secrets remain inert on staging.
            if (wp_get_environment_type() !== 'production'
                || strtolower((string) wp_parse_url(home_url('/'), PHP_URL_HOST)) !== 'sonnenblume-mg.com') {
                return false;
            }
            $config = SNB_OPERATIONS_SMTP;
            if (!static::valid_configuration($config)
                || !in_array($target, ['kontakt@sonnenblume-mg.com', 'kurse@sonnenblume-mg.com', 'vorstand@sonnenblume-mg.com'], true)) {
                return false;
            }
            if (!class_exists(\PHPMailer\PHPMailer\PHPMailer::class)) {
                require_once ABSPATH . WPINC . '/PHPMailer/Exception.php';
                require_once ABSPATH . WPINC . '/PHPMailer/PHPMailer.php';
                require_once ABSPATH . WPINC . '/PHPMailer/SMTP.php';
            }
            $mailer = new \PHPMailer\PHPMailer\PHPMailer(true);
            $mailer->isSMTP();
            $mailer->Host = strtolower($config['host']);
            $mailer->Port = $config['port'];
            $mailer->SMTPAuth = true;
            $mailer->Username = $config['username'];
            $mailer->Password = $config['password'];
            $mailer->SMTPSecure = $config['port'] === 465
                ? \PHPMailer\PHPMailer\PHPMailer::ENCRYPTION_SMTPS
                : \PHPMailer\PHPMailer\PHPMailer::ENCRYPTION_STARTTLS;
            $mailer->SMTPOptions = [
                'ssl' => ['verify_peer' => true, 'verify_peer_name' => true, 'allow_self_signed' => false],
            ];
            $mailer->SMTPDebug = 0;
            $mailer->Timeout = 8;
            $mailer->CharSet = 'UTF-8';
            $mailer->isHTML(false);
            $mailer->setFrom($config['username'], 'SONNENBLUME');
            $mailer->addAddress($target);
            $mailer->addReplyTo($reply_email, $reply_name);
            $mailer->Subject = $subject;
            $mailer->Body = $body;
            return (bool) $mailer->send();
        } catch (\Throwable $error) {
            // Applications are already stored. Never expose SMTP errors or fall back to another sender.
            return false;
        }
    }

    /** @internal Validate the private wp-config.php declaration, not request data. */
    public static function valid_configuration($config) {
        return is_array($config)
            && is_string($config['host'] ?? null)
            && preg_match('/\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.kasserver\.com\z/i', $config['host']) === 1
            && in_array($config['port'] ?? null, [465, 587], true)
            && is_string($config['username'] ?? null)
            && is_email($config['username'])
            && str_ends_with(strtolower($config['username']), '@sonnenblume-mg.com')
            && is_string($config['password'] ?? null)
            && $config['password'] !== '';
    }
}
