const root = document.documentElement;
const theme = document.querySelector('#theme');
function apply(dark) {
  root.dataset.theme = dark ? 'dark' : 'light';
  theme.title = dark ? 'Light mode' : 'Dark mode';
  theme.querySelector('span').textContent = theme.title;
}
apply(
  (localStorage.getItem('theme') ||
    (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')) === 'dark',
);
theme.onclick = () => {
  apply(root.dataset.theme !== 'dark');
  localStorage.setItem('theme', root.dataset.theme);
};
document.querySelector('#print')?.addEventListener('click', () => window.print());
const currentPage = location.pathname.startsWith('/admin/') ? '/admin' : location.pathname;
document.querySelector('nav a[href="' + currentPage + '"]:not(.brand)')?.setAttribute('aria-current', 'page');
const form = document.querySelector('#goal');
if (form) {
  const fields = form.elements,
    results = document.querySelector('#results');
  if (fields.zone.hasAttribute('data-local'))
    fields.zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const plan = fields.template;
  const fit = document.querySelector('#fit');
  const useDistance = document.querySelector('#use-plan-distance');
  const plans = [...plan.options].filter((option) => option.value);
  const matches = (option) => {
    const difference = Math.abs(Number(option.dataset.distance) - Math.round(fields.km.valueAsNumber * 1000));
    if (option.dataset.keepDay) return difference === 0 && fields.day.value === option.dataset.keepDay;
    return difference <= 5;
  };
  let raceOnly = !plan.value && !!fields.goal;
  let defaultDistance = !fields.goal;

  function showFit() {
    const selected = plan.selectedOptions[0];
    const mismatch = selected.value && !matches(selected);
    const km = Number(selected.dataset.distance) / 1000;
    const message =
      mismatch && selected.dataset.keepDay
        ? 'This schedule is only available for the original race date and distance. Choose another plan or race only.'
        : mismatch
          ? 'This plan is for ' + km + ' km. Change the race distance or choose another plan.'
          : '';
    plan.setCustomValidity(message);
    fit.textContent =
      message ||
      (fields.km.value && !plans.some(matches)
        ? 'No plan fits this distance. Save a race-only goal to log your runs.'
        : '');
    useDistance.hidden = !mismatch || !!selected.dataset.keepDay;
    if (mismatch)
      useDistance.textContent = 'Use ' + km + ' km' + (fields.signature.value ? ' as a manual race' : '');
  }
  function distanceChanged() {
    defaultDistance = false;
    // Keep an explicit race-only choice and never default to a specialist plan.
    if (!raceOnly && !matches(plan.selectedOptions[0])) {
      plan.value = plans.find((option) => matches(option) && option.value.startsWith('steady-'))?.value || '';
    }
    showFit();
  }
  function applyPlanDistance() {
    fields.km.value = Number(plan.selectedOptions[0].dataset.distance) / 1000;
    fields.signature.value = '';
    showFit();
  }
  plan.onchange = () => {
    raceOnly = !plan.value;
    if (defaultDistance && !raceOnly) applyPlanDistance();
    else showFit();
  };
  useDistance.onclick = applyPlanDistance;
  showFit();
  let timer,
    seq = 0;
  for (const key of ['name', 'city', 'day', 'km'])
    fields[key].addEventListener('input', () => {
      fields.signature.value = '';
      if (key === 'km') distanceChanged();
      else showFit();
      results.replaceChildren();
      clearTimeout(timer);
      const q = fields.namedItem('name').value.trim(),
        request = ++seq;
      if (key !== 'name' || q.length < 2) return;
      timer = setTimeout(async () => {
        try {
          const response = await fetch('/races?q=' + encodeURIComponent(q));
          if (!response.ok) throw Error();
          const data = await response.json();
          if (request !== seq) return;
          if (!data.length) results.textContent = 'No matches. Enter the race below.';
          for (const r of data) {
            const row = document.createElement('div'),
              btn = document.createElement('button'),
              link = document.createElement('a');
            btn.type = 'button';
            btn.className = 'quiet';
            btn.textContent = [
              r.name,
              r.day + (r.tentative ? ' (provisional)' : ''),
              r.city,
              r.country,
              r.distance / 1000 + ' km',
            ]
              .filter(Boolean)
              .join(' · ');
            link.href = r.source_url;
            link.textContent = 'Source';
            btn.onclick = () => {
              for (const key of ['name', 'day', 'city', 'provider_id', 'source_url', 'signature'])
                fields.namedItem(key).value = r[key];
              fields.km.value = r.distance / 1000;
              distanceChanged();
              results.replaceChildren();
              fields.day.focus();
            };
            row.append(btn, link);
            results.append(row);
          }
        } catch {
          if (request === seq) results.textContent = 'Search unavailable. Enter your race manually.';
        }
      }, 350);
    });
}
document.querySelector('#csv')?.addEventListener('change', async (e) => {
  if (e.target.files.length) e.target.form.querySelector('textarea').value = await e.target.files[0].text();
});
const raceHeader = document.querySelector('[data-zone][data-date]');
if (raceHeader) {
  const localDay = new Intl.DateTimeFormat('sv-SE', { timeZone: raceHeader.dataset.zone });
  // Refresh at the athlete's date change, without discarding in-progress workout edits.
  let dirty = false;
  document.addEventListener('input', () => {
    dirty = true;
  });
  setInterval(() => {
    if (!dirty && localDay.format(new Date()) !== raceHeader.dataset.date) location.reload();
  }, 60000);
}

const sheet = document.querySelector('.sheet');
if (sheet) {
  // One guide per session. Keep it beside the timetable on desktop and directly
  // under the selected day on narrow screens so the runner doesn't lose their place.
  const slot = document.querySelector('.guide-slot');
  const mobile = matchMedia('(max-width: 760px)');
  const buttons = [...sheet.querySelectorAll('button.session')];
  let selected;
  function select(button) {
    if (selected) {
      selected.setAttribute('aria-pressed', false);
      document.getElementById(selected.getAttribute('aria-controls')).hidden = true;
    }
    selected = button;
    if (!button) return;
    button.setAttribute('aria-pressed', true);
    const guide = document.getElementById(button.getAttribute('aria-controls'));
    (mobile.matches ? button.parentElement : slot).append(guide);
    guide.hidden = false;
  }
  buttons.forEach((button, i) => {
    button.addEventListener('click', () => {
      select(mobile.matches && button === selected ? null : button);
      if (mobile.matches && selected) button.parentElement.scrollIntoView({ block: 'nearest' });
    });
    button.addEventListener('keydown', (e) => {
      const next = buttons[i + (e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0)];
      if (!next || next === button) return;
      e.preventDefault();
      select(next);
      next.focus();
    });
  });
  const initial = sheet.querySelector('[aria-pressed=true]');
  select(initial);
  mobile.addEventListener('change', () => select(selected || initial));
  const strip = document.querySelector('.week-strip');
  if (strip) {
    const active = strip.querySelector('[aria-current]');
    strip.scrollLeft = active.offsetLeft - (strip.clientWidth - active.offsetWidth) / 2;
  }
}

function openWorkout() {
  if (!/^#w\d+$/.test(location.hash)) return;
  const workout = document.getElementById(location.hash.slice(1));
  if (workout) {
    workout.open = true;
    workout.scrollIntoView({ block: 'center' });
  }
}
openWorkout();
window.addEventListener('hashchange', openWorkout);
