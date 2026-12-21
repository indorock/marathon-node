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
if (document.querySelector('[data-plans-changed]')) {
  localStorage.setItem('plansUpdated', String(Date.now()));
}
const form = document.querySelector('#goal');
if (form) {
  const fields = form.elements,
    results = document.querySelector('#results');
  if (fields.zone.hasAttribute('data-local'))
    fields.zone.value = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const weeklyUnit = document.querySelector('#weekly-unit');
  const metres = () => fields.units.value === 'mi' ? 1609.344 : 1000;
  let baseline = fields.weekly.valueAsNumber * metres();
  fields.weekly.oninput = () => { baseline = fields.weekly.valueAsNumber * metres(); };
  fields.units.onchange = () => {
    weeklyUnit.textContent = fields.units.value;
    if (Number.isFinite(baseline)) fields.weekly.value = String(+(baseline / metres()).toFixed(1));
  };
  const plan = fields.template;
  const fit = document.querySelector('#fit');
  const useDistance = document.querySelector('#use-plan-distance');
  const choices = () => [...plan.options].filter((option) => option.value);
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
    const count = choices().filter(matches).length;
    fit.textContent =
      message ||
      (!fields.km.value
        ? ''
        : !count
          ? 'No plan fits this distance. Save a race-only goal to log your runs.'
          : count > 1
            ? count + ' training plans available at this distance.'
            : '');
    useDistance.hidden = !mismatch || !!selected.dataset.keepDay;
    if (mismatch)
      useDistance.textContent = 'Use ' + km + ' km' + (fields.signature.value ? ' as a manual race' : '');
  }
  function matchPlan() {
    if (!raceOnly && !matches(plan.selectedOptions[0])) {
      const options = choices().filter(matches);
      // Prefer the standard plan. Offer a choice when several specialist plans fit.
      const best =
        options.find((option) => option.value.startsWith('steady-')) ??
        (options.length === 1 ? options[0] : null);
      plan.value = best?.value || '';
    }
    showFit();
  }
  function distanceChanged() {
    defaultDistance = false;
    matchPlan();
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
  matchPlan();

  // Keep the form and unsaved race details intact when an admin changes the catalogue.
  let version = 0;
  async function refreshPlans() {
    const request = ++version;
    try {
      const response = await fetch(
        '/settings/plans' + (fields.goal ? '?goal=' + encodeURIComponent(fields.goal.value) : ''),
      );
      if (!response.ok || response.redirected) return;
      const data = await response.json();
      if (request !== version) return;
      const current = choices();
      if (
        current.length === data.length &&
        data.every(
          (t, i) =>
            current[i].value === t.name &&
            current[i].textContent === t.label &&
            current[i].dataset.keepDay === t.keepDay &&
            Number(current[i].dataset.distance) === t.distance,
        )
      )
        return;
      const selected = plan.value;
      const options = data.map((t) => {
        const option = new Option(t.label, t.name, t.selected, t.name === selected);
        option.dataset.distance = t.distance;
        if (t.keepDay) option.dataset.keepDay = t.keepDay;
        return option;
      });
      plan.replaceChildren(plan.options[0], ...options);
      const retained = options.some((o) => o.value === selected);
      plan.value = retained ? selected : '';
      if (retained || raceOnly) showFit();
      else if (selected) {
        showFit();
        fit.textContent = 'That plan is no longer available. Choose another plan or keep race only.';
      } else matchPlan();
    } catch {
      // Keep using the rendered options while offline. The server validates every preview.
    }
  }
  window.addEventListener('storage', (event) => {
    if (event.key === 'plansUpdated') refreshPlans();
  });
  window.addEventListener('focus', refreshPlans);
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) refreshPlans();
  });
  plan.addEventListener('focus', refreshPlans);
  fields.km.addEventListener('focus', refreshPlans);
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

function openLogOrWorkout() {
  if (!/^#(?:w|strava-|run-)\d+$/.test(location.hash)) return;
  const workout = document.getElementById(location.hash.slice(1));
  if (workout) {
    workout.open = true;
    workout.scrollIntoView({ block: 'center' });
  }
}
openLogOrWorkout();
window.addEventListener('hashchange', openLogOrWorkout);

const newPlan = document.querySelector('#new-plan');
if (newPlan) {
  const { copy, weeks, km } = newPlan.elements;
  const hint = document.querySelector('#plan-start-hint');
  const blankHint = hint.textContent;
  let enteredLength = false;
  let enteredDistance = false;
  function showSource() {
    const source = copy.selectedOptions[0];
    const change = Number(weeks.value) - Number(source.dataset.weeks);
    const lengthNote =
      change < 0
        ? 'The last ' + weeks.value + ' weeks will be copied, including race week.'
        : change > 0
          ? 'Blank weeks will be added at the start to keep race week at the end.'
          : 'All weeks and workout guides will be copied.';
    hint.textContent = copy.value
      ? lengthNote + ' Review the workouts before enabling the new plan.'
      : blankHint;
  }
  copy.addEventListener('change', () => {
    if (copy.value) {
      const source = copy.selectedOptions[0];
      if (!enteredLength) weeks.value = source.dataset.weeks;
      if (!enteredDistance) km.value = Number(source.dataset.distance) / 1000;
    }
    showSource();
  });
  weeks.addEventListener('input', () => {
    enteredLength = true;
    showSource();
  });
  km.addEventListener('input', () => {
    enteredDistance = !!km.value;
  });
  showSource();
}

const filterDistance = document.querySelector('#filter-distance');
if (filterDistance) {
  filterDistance.hidden = false;
  filterDistance.onchange = () => {
    for (const group of document.querySelectorAll('.plan-group')) {
      group.hidden = !!filterDistance.value && group.dataset.distance !== filterDistance.value;
    }
  };
  filterDistance.onchange();
}

// The invite is already bound to this session. Keep the token out of browser history.
if (location.pathname === '/join' && location.search) history.replaceState(null, '', '/join');

document.querySelector('#copy-invite')?.addEventListener('click', async (event) => {
  const button = event.currentTarget;
  const url = document.querySelector('#invite-link').href;
  try {
    await navigator.clipboard.writeText(url);
    button.textContent = 'Link copied';
  } catch {
    button.textContent = url;
  }
});

const publishDialog = document.querySelector('#publish-dialog');
if (publishDialog) {
  document.querySelector('#publish-weekly').onclick = () => publishDialog.showModal();
  publishDialog.querySelector('button[type="button"]').onclick = () => publishDialog.close();
}

const coachQuestion = document.querySelector('#coach-question');
if (coachQuestion) {
  const status = document.querySelector('#coach-wait');
  const buttons = coachQuestion.querySelectorAll('button');
  let resetTimer;
  function resetCoachQuestion() {
    clearTimeout(resetTimer);
    coachQuestion.removeAttribute('aria-busy');
    for (const button of buttons) button.removeAttribute('aria-disabled');
    status.textContent = '';
  }
  coachQuestion.addEventListener('submit', (event) => {
    if (coachQuestion.hasAttribute('aria-busy')) {
      event.preventDefault();
      return;
    }
    coachQuestion.setAttribute('aria-busy', 'true');
    // Disabling the submitter before native form submission drops the preset value.
    for (const button of buttons) button.setAttribute('aria-disabled', 'true');
    status.textContent = 'Coach is reviewing your training…';
    status.scrollIntoView({ block: 'nearest' });
    // Recover if the browser stops navigation before the response arrives.
    resetTimer = setTimeout(resetCoachQuestion, 30000);
  });
  window.addEventListener('pageshow', resetCoachQuestion);
}

const totalsPicker = document.querySelector('#totals-picker');
if (totalsPicker) {
  const { range, from, to } = totalsPicker.elements;
  function showDates() {
    const custom = range.value === 'custom';
    totalsPicker.querySelector('.totals-dates').hidden = !custom;
    from.disabled = to.disabled = !custom;
    to.min = from.value;
  }
  showDates();
  from.addEventListener('input', showDates);
  range.addEventListener('change', () => {
    showDates();
    if (range.value !== 'custom') totalsPicker.requestSubmit();
  });
}

// Keep unfinished date selections and sharing forms intact during refreshes.
if (document.querySelector('.tracker-dashboard')) {
  let refreshing = false;
  async function refreshTracker() {
    if (refreshing || document.hidden) return;
    refreshing = true;
    try {
      const response = await fetch(location.href);
      if (!response.ok || response.redirected) return;
      const page = new DOMParser().parseFromString(await response.text(), 'text/html');
      for (const selector of ['#totals-results', '#recent', '#ranking']) {
        const panel = document.querySelector(selector);
        const update = page.querySelector(selector);
        if (panel && update && !panel.contains(document.activeElement) && !panel.isEqualNode(update))
          panel.replaceWith(update);
      }
    } catch {
      // Keep the last snapshot while offline.
    } finally {
      refreshing = false;
    }
  }
  setInterval(refreshTracker, 15000);
  document.addEventListener('visibilitychange', refreshTracker);
}
