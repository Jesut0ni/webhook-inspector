// Runs before Vercel Web Analytics loads. Page views are reported without the part after #,
// which holds your webhook URL's id: analytics count visits, they never need to know which URL.
window.va = window.va || function () { (window.vaq = window.vaq || []).push(arguments); };
window.va('beforeSend', function (event) {
  return Object.assign({}, event, { url: String(event.url).split('#')[0] });
});
