# App connection environment regressions

- Moving environment I/O out of the bridge lifecycle broke the existing integration guard. It now checks that the two Incus write paths verify what was stored and that the lifecycle still reports an environment rollback failure.
