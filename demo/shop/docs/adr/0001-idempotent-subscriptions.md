# 1. Subscriptions are idempotent per email

Date: 2026-03-02

## Context
Users double-click "Subscribe" and mobile networks retry requests. We were charging some people twice.

## Decision
`createSubscription` first looks up an existing active subscription for the email and returns it instead of charging again. The charge uses an idempotency key derived from the email and the plan.

## Consequences
- No double charges, even if the request is retried.
- A user cannot hold two Pro subscriptions with one email. Teams will need a separate plan later.
