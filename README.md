# Webhook Inspector

[![CI](https://github.com/Jesut0ni/webhook-inspector/actions/workflows/ci.yml/badge.svg)](https://github.com/Jesut0ni/webhook-inspector/actions/workflows/ci.yml)

Get a URL, point a webhook at it, and see exactly what arrives.

**[Try it live →](https://webhookinspect.vercel.app/)**

![Webhook Inspector: a webhook URL, a button to send a sample, and a Mono webhook that arrived, summarised as "Mono · Webhook test"](docs/screenshot.png)

When something happens, like a payment going through, services such as Paystack, Flutterwave and Mono send a message to your server. That message is a webhook. While you are building, you cannot see what they actually send. Webhook Inspector gives you a URL to paste into their dashboard, and shows every message that arrives.

## What it does

- **A URL straight away.** Open the page and your webhook URL is ready. No sign-up.
- **A plain summary of each message.** For example, "Paystack · Payment succeeded · ₦45,500 · ref_7Xk2". It reads Paystack, Flutterwave, Mono, Stripe, GitHub, Shopify and Slack messages, and converts kobo and cents into real amounts.
- **Everything that was sent.** The body, formatted, plus headers, query and method, exactly as they arrived. Binary bodies are kept byte for byte.
- **Signature checks.** Paste your webhook secret to check a message is genuine and was not changed. Works for Paystack, Flutterwave, Mono, Stripe, GitHub, Shopify, Slack and Standard Webhooks (Svix). The check runs in your browser: the secret is never sent anywhere or saved.
- **URL checks answered for you.** Some services check a URL before they will send to it. Webhook Inspector answers Slack, Meta (WhatsApp, Facebook, Instagram), Microsoft (Teams, Outlook), Dropbox and Asana automatically, so the URL is accepted. Zoom and X (Twitter) need an answer calculated with your app's secret, so they cannot be answered without storing that secret on the server, which this tool never does.
- **Failure testing.** Make the URL answer 500, 404 or another error instead of 200, to see how the sender retries.
- **Replay.** Copy any message as a curl command and send it to your own server.
- **A sample webhook,** so you can see how it works without setting anything up.
- **Explain it.** Open a message in [API Response Explainer](https://github.com/Jesut0ni/api-response-explainer) to have its fields explained.

## Privacy and limits

Webhook URLs and the messages they catch are **deleted automatically after 24 hours**. URLs are 12 random characters, so they cannot be guessed, and there is no list of them anywhere. Your secrets never leave the browser.

The site uses Vercel Web Analytics to count page views. It sets no cookies, and the page strips your webhook URL's id from the address before anything is counted.

To keep the service free and hard to abuse:

| Limit | Value |
|---|---|
| Body size | 256 KB |
| Messages kept per URL | The newest 100 |
| Messages accepted per URL | 1,000 |
| New URLs per network | 30 an hour |

Do not send real customer data to a URL you share with others. Anyone with the URL can see what it caught.

## How it works

- The page is plain HTML, CSS and JavaScript, with no build step.
- Two Vercel Edge Functions: `api/hook.js` catches any request to `/h/<id>/…`, and `api/bins.js` creates URLs, returns new messages, changes the response status and clears messages.
- Messages are stored in Upstash Redis with a 24-hour expiry. The functions talk to it over HTTPS, with no npm packages.
- The page checks for new messages every 2 seconds while things are happening, slows down when they are not, and stops in a hidden tab.

## Run it yourself

1. Fork this repository and import it into [Vercel](https://vercel.com/new).
2. In the project, add **Upstash for Redis** under **Storage**, then redeploy.

That is all. No environment variables to set by hand: the Upstash integration adds them.

## Tests

```
npm test
```

The tests run the real API functions against a small in-memory stand-in for Redis, and check every signature format against values computed separately with Python. They run on every push.

## Read more

[You cannot fix a webhook you cannot see. I built Webhook Inspector to show you.](https://medium.com/@jesutoniomiye/you-cannot-fix-a-webhook-you-cannot-see-i-built-webhook-inspector-to-show-you-cb11471a6286), the story behind this tool on Medium.

## License

MIT
