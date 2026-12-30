const tabs = Array.from(document.querySelectorAll('[role="tab"]'));
const panels = tabs.map((tab) => document.getElementById(tab.getAttribute('aria-controls')));
const status = document.querySelector('[role="status"]');

function select(index) {
  for (const [i, tab] of tabs.entries()) {
    tab.setAttribute('aria-selected', String(i === index));
    tab.tabIndex = i === index ? 0 : -1;
    panels[i].hidden = i !== index;
  }
  status.textContent = '';
  tabs[index].focus();
}

async function copy(panel) {
  const code = panel.querySelector('code');
  try {
    await navigator.clipboard.writeText(code.textContent);
    if (!panel.hidden) status.textContent = 'Copied';
  } catch {
    if (panel.hidden) return;
    window.getSelection().selectAllChildren(code);
    status.textContent = 'Text selected. Use your device’s Copy command.';
  }
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener('click', () => select(index));
  tab.addEventListener('keydown', (event) => {
    const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    select((next + tabs.length) % tabs.length);
  });
  const button = panels[index].querySelector('button');
  button.addEventListener('click', () => copy(panels[index]));
  button.hidden = false;
}
