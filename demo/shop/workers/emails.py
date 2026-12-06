"""Sends welcome emails for new subscriptions. Runs as a separate worker process."""
from .templates import render_welcome


class WelcomeMailer:
    """Pulls new subscriptions from the queue and emails them."""

    def __init__(self, queue, smtp):
        self.queue = queue
        self.smtp = smtp

    def run_once(self):
        # One batch at a time so a crash never loses more than 10 emails.
        for job in self.queue.take(10):
            self.send_welcome(job["email"], job["plan"])

    def send_welcome(self, email, plan):
        body = render_welcome(email, plan)
        self.smtp.send(to=email, subject="Welcome to Pro", body=body)
