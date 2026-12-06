# Demo Shop

A tiny online shop used to try explain-it-back. Visitors can subscribe to the Pro plan and add items to a cart.

## How it is built
- `public/` is a plain HTML + JS frontend (no framework).
- `server/` is a Node HTTP API: routes call services, services call the db layer.
- `workers/emails.py` sends welcome emails from a queue (Python, to show mixed-language repos).

## Help for users
- **Subscribe**: click "Subscribe" on the home page. You are charged 10 dollars per month and can cancel any time.
- **Cart**: click "Add to cart" on a product. The cart is kept for 7 days.
