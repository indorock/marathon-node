import { comparisonAllowed } from '../lib/strava';
import { loggedTotals } from '../lib/tracker/data';
import { latestReview } from '../lib/dailyCoach';
import { askCoach, canAsk, chatConsent, dailyConsent, stravaConsent } from '../lib/aiCoach';
import { coachSettings } from '../lib/models';
import { Router } from 'express';
import { z } from 'zod';
import { rows, transaction, type DB } from '../db/pg';
import { active, duration, change, id, revise, type Athlete } from '../lib/plan';
import { overview } from '../lib/progress';
import { checks, fingerprint, impact, report, safety, suggest, summary, type Proposal } from '../lib/coach';
import { Problem } from '../lib/auth';
const coach = Router();
const prompts = {
  progress: 'How’s my training going?',
  goal: 'Am I on track for my goal time?',
  recovery: 'How does my recent distance compare with my plan?',
  next: 'Review my mileage and adjust my next workout if needed.',
};

async function context(user: Athlete, now: string, db?: DB) {
  const uid = user.id;
  if (db) await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
  const g = await active(uid, db);
  if (!g) throw new Problem('Choose a goal first.');
  if (db) await db.query('SELECT id FROM goals WHERE athlete=$1 AND id=$2 FOR UPDATE', [uid, g.id]);
  const data = await overview(uid, now, g, db, 'all'),
    history = await checks(uid, db);
  const [pending] = await rows<Proposal>(
    "SELECT * FROM proposals WHERE athlete=$1 AND goal=$2 AND state='pending'",
    [uid, g.id],
    db,
  );
  const key = fingerprint(g, now, data, history);
  const info = summary(g, data, history, now, user);
  return { g, data, history, pending, key, info };
}
coach.get('/coach', async (req, res) => {
  const uid = req.session.uid!,
    user = res.locals.user;
  const ctx = await context(user, res.locals.now);
  const { active: model } = await coachSettings();
  const week = ctx.data.stats[0];
  // Show the same personal mileage as Run tracker, even in log-only mode.
  // Only trainingLog is available to the analysis and the external service.
  const loggedMeters =
    ctx.data.connection && !ctx.data.compare
      ? loggedTotals(
          ctx.data.log.filter((r) => !r.excluded),
          week.start,
          res.locals.now,
        ).selected.meters
      : week.meters;
  const messages = await rows(
    'SELECT question,answer FROM messages WHERE athlete=$1 AND goal=$2 ORDER BY id DESC',
    [uid, ctx.g.id],
  );
  const w = ctx.data.plan.find((w) => w.id === ctx.pending?.workout);
  const volume = w ? impact(ctx.data.plan, w, ctx.pending.replacement, user.units) : '';
  const available = model && !ctx.info.warning && canAsk(model, ctx.data);
  res.render('coach', {
    prompts,
    loggedMeters,
    comparisonAllowed: comparisonAllowed(),
    review: await latestReview(uid, ctx.g.id, res.locals.now),
    consent: available ? chatConsent(uid, model.id, ctx.data) : undefined,
    daily: available ? dailyConsent(uid, model.id, ctx.g, ctx.data) : undefined,
    ...ctx,
    w,
    messages,
    volume,
    stravaContext: stravaConsent(ctx.g, ctx.data),
  });
});
coach.post('/coach/consent', async (req, res) => {
  const uid = req.session.uid!;
  const choice = req.body.choice;
  if (choice !== 'off') {
    const { data, info } = await context(res.locals.user, res.locals.now);
    const { active: model } = await coachSettings();
    if (!model || info.warning || !canAsk(model, data) || choice !== chatConsent(uid, model.id, data))
      throw new Problem('Coach settings changed. Reload Coach and try again.', 409);
  }
  await rows('UPDATE athletes SET chat_consent=$2 WHERE id=$1', [uid, choice]);
  res.redirect(303, '/coach#chat');
});
coach.post('/coach/daily', async (req, res) => {
  const uid = req.session.uid!;
  const { g, data, info } = await context(res.locals.user, res.locals.now);
  if (g.id !== id.parse(req.body.goal)) throw new Problem('Goal changed. Reload Coach.', 409);
  const model = (await coachSettings()).active;
  const consent = req.body.daily;
  if (
    consent !== 'off' &&
    (!model || !canAsk(model, data) || info.warning || consent !== dailyConsent(uid, model.id, g, data))
  )
    throw new Problem('Review settings changed. Reload Coach.', 409);
  await rows('UPDATE goals SET daily_consent=$3 WHERE athlete=$1 AND id=$2 AND active', [
    uid,
    g.id,
    consent === 'off' ? null : consent,
  ]);
  res.redirect(303, '/coach#daily');
});
coach.post('/coach', async (req, res) => {
  const uid = req.session.uid!,
    user = res.locals.user,
    now = res.locals.now;
  const preset = z.enum(['progress', 'goal', 'recovery', 'next']).optional().parse(req.body.preset);
  const question = preset
    ? prompts[preset]
    : z
        .string()
        .trim()
        .max(1000)
        .parse(req.body.question || '');
  const alt = req.body.alternate === 'yes';
  // Never hold database locks while waiting for model inference.
  // Both the saved decision and the page that submitted this question must
  // match. Old tabs cannot override a revocation or a change in data scope.
  const saved = user.chat_consent;
  const requested =
    saved && saved !== 'off' && saved === req.body.chatContext && question && !req.body.check && !alt;
  const model = requested ? (await coachSettings()).active : undefined;
  const initial = requested ? await context(user, now) : undefined;
  // Don't ask for a progress assessment of an empty subset of a populated log.
  const reviewingRuns =
    preset || /progress|training|mileage|pace|goal|distance|fitness|\bruns?\b/i.test(question);
  const missingRuns = reviewingRuns && initial?.info.logNotice && !initial.info.logSummary;
  const response =
    model &&
    initial &&
    !missingRuns &&
    !initial.info.warning &&
    saved === chatConsent(uid, model.id, initial.data)
      ? await askCoach(
          model,
          uid,
          question,
          now,
          initial.g,
          initial.data,
          initial.info.goal,
          user.units,
          Boolean(initial.pending),
          req.body.stravaContext,
        )
      : undefined;
  await transaction(async (db) => {
    await db.query('SELECT id FROM athletes WHERE id=$1 FOR UPDATE', [uid]);
    const [last] = await checks(uid, db);
    const injury = /\b(injur\w*|pain\w*|hurts?|limping)\b/i.test(question);
    const tired = /over.?train|exhausted/i.test(question);
    if (req.body.check || injury || tired) {
      const r = report.parse(
        req.body.check ? req.body : last?.report || { fatigue: 0, soreness: 0, effort: 0, minutes: 0 },
      );
      if (injury) r.injury = 'on';
      if (tired) r.overtrained = 'on';
      if (req.body.correct) {
        const edited = await rows(
          'UPDATE checkins SET report=$3 WHERE athlete=$1 AND id=$2 RETURNING id',
          [uid, id.parse(req.body.correct), r],
          db,
        );
        if (!edited.length) throw new Problem('Check-in unavailable', 404);
      } else await db.query('INSERT INTO checkins(athlete,day,report) VALUES($1,$2,$3)', [uid, now, r]);
    }
    const { g, data, history, key, info, pending } = await context(user, now, db);
    const previous = pending?.fingerprint === key ? pending : undefined;
    const ai =
      initial?.g.id === g.id && initial.key === key && initial.pending?.id === pending?.id && !info.warning
        ? response
        : undefined;
    const intent = ai && ['move', 'easier', 'rest'].includes(ai.intent) ? ai.intent : '';
    const option =
      preset && preset !== 'next'
        ? undefined
        : suggest(g, data, history, now, user, question + ' ' + intent, alt, previous?.workout);
    const explain = (/why|reason|explain/i.test(question) || ai?.intent === 'explain') && previous && !alt;
    let answer = info.action;
    if (explain)
      answer =
        previous.reason +
        ' This changes ' +
        data.plan.find((w) => w.id === previous.workout)?.description +
        ' to ' +
        previous.replacement.description +
        '.';
    else if (preset === 'goal')
      answer = 'Goal time · ' + duration(g.target) + '. ' + info.goal + ' ' + info.action;
    else if (preset === 'progress') answer = info.consistency + ' ' + info.goal + ' ' + info.action;
    else if (preset === 'recovery') answer = info.consistency + ' ' + info.action;
    else if (/target|goal|realistic|pace|finish/i.test(question)) answer = info.goal + ' ' + info.action;
    else if (
      /behind|progress|volume|mileage|kilomet|distance|miss|track|why|training|recorded|logged|\bruns?\b/i.test(
        question,
      )
    )
      answer = info.consistency + ' ' + info.action;
    else if (!option && question)
      answer +=
        ' I can review progress, assess your goal or propose a shorter run, a rest day or a move. Try “Why am I behind?”';
    if (ai) answer = ai.answer + (explain ? ' ' + previous.reason : '');
    else if (reviewingRuns && info.logNotice && !info.logSummary && !info.warning) answer = info.logNotice;
    else if (requested) answer = 'Using local guidance for this question. ' + answer;
    if (option && !explain) {
      await db.query(
        "UPDATE proposals SET state='superseded' WHERE athlete=$1 AND goal=$2 AND state='pending'",
        [uid, g.id],
      );
      await db.query(
        'INSERT INTO proposals(athlete,goal,workout,fingerprint,replacement,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [uid, g.id, option.w.id, key, option.replacement, option.reason],
      );
      answer += ' Review the change to ' + option.w.day + ' below. ' + option.reason;
    }
    await db.query(
      'INSERT INTO messages(athlete,goal,question,answer,ai_reply,ai_provider,ai_model,strava_scope) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [
        uid,
        g.id,
        question || (alt ? 'Another option' : req.body.correct ? 'Corrected check-in' : 'Check-in'),
        answer,
        ai?.answer,
        ai?.provider,
        ai?.model,
        ai?.scope,
      ],
    );
  });
  res.redirect(303, question ? '/coach#coach-reply' : '/coach');
});
coach.post('/proposal/:id', async (req, res) => {
  const uid = req.session.uid!,
    user = res.locals.user,
    now = res.locals.now;
  const pid = id.parse(req.params.id),
    action = z.enum(['accept', 'decline', 'edit']).parse(req.body.action);
  await transaction(async (db) => {
    const { g, data, pending, key, history } = await context(user, now, db);
    if (!pending || pending.id !== pid) throw new Problem('Proposal no longer available.', 409);
    if (action === 'decline') {
      await db.query("UPDATE proposals SET state='declined' WHERE athlete=$1 AND id=$2", [uid, pid]);
      return;
    }
    const w = data.plan.find((w) => w.id === pending.workout);
    if (pending.fingerprint !== key || !w || w.status !== 'planned' || w.day < now)
      throw new Problem('Your plan or log changed. Ask for a new option.', 409);
    const edit = change.parse(action === 'edit' ? req.body : pending.replacement);
    if (
      edit.day < now ||
      edit.day >= g.day ||
      data.plan.some(
        (x) => x.id !== w.id && x.kind !== 'rest' && x.status !== 'skipped' && x.day === edit.day,
      )
    )
      throw new Problem('Choose a free training day before your race.');
    if (
      safety(history, now).warning &&
      (edit.kind !== 'rest' ||
        edit.meters !== 0 ||
        edit.seconds !== 0 ||
        edit.day !== w.day ||
        edit.description !== 'Rest and reassess')
    )
      throw new Problem('Only rest is available during this check-in.');
    if (action === 'edit') {
      await db.query("UPDATE proposals SET state='superseded' WHERE athlete=$1 AND id=$2", [uid, pid]);
      await db.query(
        'INSERT INTO proposals(athlete,goal,workout,fingerprint,replacement,reason) VALUES($1,$2,$3,$4,$5,$6)',
        [uid, g.id, w.id, key, edit, 'Edited by athlete. Review before accepting.'],
      );
      return;
    }
    await revise(db, uid, w.id, edit, 'planned', pending.reason);
    await db.query("UPDATE proposals SET state='accepted' WHERE athlete=$1 AND id=$2", [uid, pid]);
  });
  res.redirect(303, '/coach');
});
export default coach;
