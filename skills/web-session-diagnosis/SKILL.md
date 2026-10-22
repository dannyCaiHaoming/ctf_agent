# Web Session Diagnosis

Version: 1

Use this method when a Web task has login, account state, CSRF state, or a response that appears to depend on an earlier request.

## Minimal checks

1. Read the supplied challenge material and use only routes, form fields, and actions supported by that evidence.
2. Record the request method and response status. Treat 3xx as a redirect signal; inspect the reported in-scope `redirect_location` and choose whether a separate request is justified. Redirects are not followed automatically.
3. After a normal login or state-changing request, make one request to the evidenced protected route in the same HTTP session. Compare it with an unauthenticated request made in a separate session when that comparison is useful.
4. Use `set_cookie_names` and `cookie_names_sent` to tell whether the host received and later sent session state. Cookie values are host-owned and are not shown. Judge authentication from the protected response as well as these summaries.
5. If the protected response still looks unauthenticated, check status, redirect destination, route, method, and whether the cookie name was sent before trying another supported login flow. Do not repeatedly guess routes or credentials without new evidence.

## Interpret results

- A login response that sets a cookie proves only that state was issued, not that login succeeded.
- A later request that sends the cookie and reaches the protected page supports session continuity; it does not prove a vulnerability or a solved challenge.
- A redirect to a login page, an authorization error, or a missing cookie is evidence to revise the session hypothesis. Keep cross-origin redirects blocked.
- If the response does not distinguish authenticated from unauthenticated state, seek another evidence-backed observation or report the limitation. Do not register a candidate from an ambiguous response.

## Stop and change direction

Do not repeat an unchanged request sequence after it fails. Preserve the observed status, safe redirect location, cookie-name summaries, and response evidence, then use the challenge material to select a different falsifiable check. Never expose or copy cookie values into notes, tool arguments, or candidate data.
