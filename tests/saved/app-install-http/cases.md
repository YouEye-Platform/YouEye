# App install HTTP behavior

- A health endpoint redirects to an unresolvable HTTPS sign-in address. The first app response counts as healthy. HTTP 500 stays unhealthy.
- A setup POST can take 45 seconds with a 90-second limit. The transport’s own header and body limits must allow the full configured budget.
- A slow address lookup ends within the setup deadline with a safe reason. The app receives no request.
- After a connection refusal the runner waits and retries within the original budget. A timeout or socket loss after a request starts does not replay the POST.
- HTTP 421 reaches the installer without a second POST, even if the same server would accept a later request.
- HTTP 503 headers followed by a stalled body retain status 503 in the install reason.
- A setup path fragment stays local and does not reach the app.
- A failed request’s public message and durable history keep the path template and reason without substituting secrets, retaining the query, or copying the response body.
- An explicit HTTP timeout in either setup or removal requires YouEye 0.11.0 in the Market. A missing or older requirement is rejected.
- An app that reads a setup POST and closes the connection without answering is named as having closed the connection (not "the HTTP request failed"), and the POST is sent once (setup-runner.test.ts "an app that closes the connection before it answers…", "a connection lost after a request starts never resends a POST").
- A step with allow_failure that is cut at its file's deadline ends the file, also when its timer ends a few milliseconds before the clock says so (setup-runner.test.ts "a step cut at the setup file's deadline…"). It was taken for a failure within the time, and allowed.
