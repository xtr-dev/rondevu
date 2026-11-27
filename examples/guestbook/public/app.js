// An ordinary web page: it talks to "its server" with fetch and an event stream. That the
// server is a program on someone's computer, reached peer to peer, is invisible from here.
const $ = (id) => document.getElementById(id);

function show(entry) {
  const item = document.createElement('li');
  const who = document.createElement('strong');
  who.textContent = entry.name;
  const key = document.createElement('code');
  key.textContent = entry.key;
  const when = document.createElement('time');
  when.textContent = new Date(entry.at).toLocaleTimeString();
  const text = document.createElement('p');
  text.textContent = entry.text;
  item.append(who, ' ', key, ' ', when, text);
  $('entries').prepend(item);
  $('empty').hidden = true;
}

for (const entry of await (await fetch('/api/entries')).json()) show(entry);

const events = new EventSource('/api/events');
events.onmessage = (event) => {
  const update = JSON.parse(event.data);
  if (update.entry) show(update.entry);
  if (update.visitors) $('visitors').textContent = `${update.visitors} here now`;
};

$('form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const response = await fetch('/api/entries', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: $('name').value, text: $('text').value }),
  });
  $('error').hidden = response.ok;
  if (!response.ok) $('error').textContent = (await response.json()).error;
  else {
    $('text').value = '';
    $('text').focus();
  }
});
