/**
 * Shop-O-Holics Customer REST Authentication Snippet for WordPress Code Snippets
 *
 * Target Endpoint: POST /wp-json/shopoholics/v1/login
 * Required WordPress Configuration (wp-config.php):
 *   define('SHOPOHOLICS_AUTH_SHARED_SECRET', '<strong-64-char-random-secret>');
 *   (Must match WP_AUTH_SHARED_SECRET in Next.js / Vercel server environment variables.)
 *
 * Note: Do NOT include opening <?php tag when pasting into WordPress Code Snippets plugin.
 */

add_action('rest_api_init', function () {
    register_rest_route('shopoholics/v1', '/login', array(
        'methods'             => 'POST',
        'callback'            => 'shopoholics_handle_customer_login',
        'permission_callback' => 'shopoholics_verify_internal_auth_signature',
    ));
});

/**
 * Retrieves the server-to-server shared secret from wp-config.php constant or environment.
 */
function shopoholics_get_auth_shared_secret() {
    if (defined('SHOPOHOLICS_AUTH_SHARED_SECRET') && is_string(SHOPOHOLICS_AUTH_SHARED_SECRET) && SHOPOHOLICS_AUTH_SHARED_SECRET !== '') {
        return SHOPOHOLICS_AUTH_SHARED_SECRET;
    }

    $env_secret = getenv('WP_AUTH_SHARED_SECRET');
    if (is_string($env_secret) && $env_secret !== '') {
        return $env_secret;
    }

    $alt_secret = getenv('SHOPOHOLICS_AUTH_SHARED_SECRET');
    if (is_string($alt_secret) && $alt_secret !== '') {
        return $alt_secret;
    }

    return '';
}

/**
 * Verifies HMAC-SHA256 signature, timestamp freshness, and single-use nonce from Next.js backend.
 */
function shopoholics_verify_internal_auth_signature($request) {
    $secret = shopoholics_get_auth_shared_secret();
    if (empty($secret) || strlen($secret) < 32) {
        return new WP_Error(
            'auth_not_configured',
            'Server-to-server authentication is not configured.',
            array('status' => 503)
        );
    }

    $timestamp = trim((string) $request->get_header('x-shopoholics-timestamp'));
    $nonce     = trim((string) $request->get_header('x-shopoholics-nonce'));
    $client_ip = trim((string) $request->get_header('x-shopoholics-client-ip'));
    $signature = strtolower(trim((string) $request->get_header('x-shopoholics-signature')));

    if ($timestamp === '' || $nonce === '' || $signature === '' || !ctype_digit($timestamp)) {
        return new WP_Error(
            'unauthorized_client',
            'Unauthorized request.',
            array('status' => 401)
        );
    }

    // Reject requests outside a +/- 120-second clock skew window
    if (abs(time() - (int) $timestamp) > 120) {
        return new WP_Error(
            'unauthorized_client',
            'Expired authentication signature.',
            array('status' => 401)
        );
    }

    if (!preg_match('/^[a-f0-9]{16,64}$/i', $nonce) || !preg_match('/^[a-f0-9]{64}$/', $signature)) {
        return new WP_Error(
            'unauthorized_client',
            'Invalid authentication signature format.',
            array('status' => 401)
        );
    }

    // Prevent single-window replay of signed requests using short-lived nonce transient
    $nonce_key = 'shopoh_nonce_' . hash('sha256', $nonce);
    if (get_transient($nonce_key)) {
        return new WP_Error(
            'unauthorized_client',
            'Replay request rejected.',
            array('status' => 401)
        );
    }

    $raw_body       = (string) $request->get_body();
    $signing_string = $timestamp . '.' . $nonce . '.' . $client_ip . '.' . $raw_body;
    $expected_sig   = hash_hmac('sha256', $signing_string, $secret);

    if (!hash_equals($expected_sig, $signature)) {
        return new WP_Error(
            'unauthorized_client',
            'Unauthorized request.',
            array('status' => 401)
        );
    }

    set_transient($nonce_key, 1, 180);

    return true;
}

/**
 * Increments brute-force rate limit counters (per IP+email, per email, and per IP).
 */
function shopoholics_record_failed_login_attempt($client_ip, $email) {
    $window = 15 * MINUTE_IN_SECONDS;

    if ($email !== '') {
        $email_key = 'shopoh_auth_email_' . hash('sha256', $email);
        $email_attempts = (int) get_transient($email_key);
        set_transient($email_key, $email_attempts + 1, $window);

        if ($client_ip !== '' && $client_ip !== 'unknown') {
            $pair_key = 'shopoh_auth_pair_' . hash('sha256', $client_ip . '|' . $email);
            $pair_attempts = (int) get_transient($pair_key);
            set_transient($pair_key, $pair_attempts + 1, $window);
        }
    }

    if ($client_ip !== '' && $client_ip !== 'unknown') {
        $ip_key = 'shopoh_auth_ip_' . hash('sha256', $client_ip);
        $ip_attempts = (int) get_transient($ip_key);
        set_transient($ip_key, $ip_attempts + 1, $window);
    }
}

function shopoholics_handle_customer_login($request) {
    // 1. Accept ONLY Email Address & Password
    $raw_email = $request->get_param('email');
    $password  = $request->get_param('password');

    // Generic Failure Response (HTTP 401)
    $generic_error = new WP_Error(
        'invalid_credentials',
        'Invalid email address or password.',
        array('status' => 401)
    );

    if (empty($raw_email) || empty($password) || !is_string($password) || !is_email($raw_email)) {
        return $generic_error;
    }

    $email = strtolower(trim(sanitize_email($raw_email)));

    // 2. Trusted Client IP (covered by verified HMAC signature) + Server-Side Brute-Force Rate Limiting
    $signed_ip = sanitize_text_field((string) $request->get_header('x-shopoholics-client-ip'));
    $remote_ip = isset($_SERVER['REMOTE_ADDR']) ? sanitize_text_field($_SERVER['REMOTE_ADDR']) : 'unknown';
    $client_ip = ($signed_ip !== '' && filter_var($signed_ip, FILTER_VALIDATE_IP))
        ? $signed_ip
        : (filter_var($remote_ip, FILTER_VALIDATE_IP) ? $remote_ip : 'unknown');

    $pair_key  = 'shopoh_auth_pair_' . hash('sha256', $client_ip . '|' . $email);
    $email_key = 'shopoh_auth_email_' . hash('sha256', $email);
    $ip_key    = 'shopoh_auth_ip_' . hash('sha256', $client_ip);

    $pair_attempts  = ($client_ip !== 'unknown') ? (int) get_transient($pair_key) : 0;
    $email_attempts = (int) get_transient($email_key);
    $ip_attempts    = ($client_ip !== 'unknown') ? (int) get_transient($ip_key) : 0;

    if ($pair_attempts >= 5 || $email_attempts >= 10 || $ip_attempts >= 20) {
        return new WP_Error(
            'rate_limited',
            'Too many login attempts. Please try again later.',
            array('status' => 429)
        );
    }

    // 3. User Lookup ONLY by Email (No Username Fallback)
    $user = get_user_by('email', $email);

    if (!$user) {
        shopoholics_record_failed_login_attempt($client_ip, $email);
        return $generic_error;
    }

    // 4. Strict Role Restriction: Allow ONLY customer and subscriber roles; explicitly block privileged roles
    $user_roles    = array_map('strtolower', (array) $user->roles);
    $blocked_roles = array('administrator', 'shop_manager', 'editor', 'author', 'contributor');
    $allowed_roles = array('customer', 'subscriber');

    if (!empty(array_intersect($blocked_roles, $user_roles)) || empty(array_intersect($allowed_roles, $user_roles))) {
        shopoholics_record_failed_login_attempt($client_ip, $email);
        return $generic_error;
    }

    // 5. WordPress Native Password Verification
    if (!wp_check_password($password, $user->user_pass, $user->ID)) {
        shopoholics_record_failed_login_attempt($client_ip, $email);
        return $generic_error;
    }

    // 6. Successful Authentication -> Reset Email & Pair Rate Limit Transients
    delete_transient($email_key);
    if ($client_ip !== 'unknown') {
        delete_transient($pair_key);
    }

    // 7. Return Safe WooCommerce Customer Payload (NO PASSWORDS, HASHES, NONCES, OR SECRETS)
    return array(
        'success'      => true,
        'customer_id'  => (int) $user->ID,
        'email'        => (string) $user->user_email,
        'first_name'   => (string) get_user_meta($user->ID, 'first_name', true) ?: $user->display_name,
        'last_name'    => (string) get_user_meta($user->ID, 'last_name', true) ?: '',
        'display_name' => (string) $user->display_name ?: $user->user_email,
    );
}
