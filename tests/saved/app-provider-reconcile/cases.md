# App provider reconciliation

- A capabilities request and the LiteLLM and Ollama provider writes all return the same platform error code. Each app gets one warning with its own name and first request ID. The whole-pass warning has its own entry, and retries with new request IDs stay quiet. See `each app refusal is logged once with the app and its first request` in `control-panel/tests/app-providers.spec.ts`.
