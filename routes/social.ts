import { Router } from 'express';
import { z } from 'zod';
import { Problem } from '../lib/auth';
import { active, id } from '../lib/plan';
import { milestones, runners } from '../lib/social';
import { rows, transaction } from '../db/pg';
const social = Router();
social.get('/community', async (req, res) => {
  const goal = await active(req.session.uid!);
  if (!goal) return res.redirect('/settings');
  const mine = await rows('SELECT id,milestone,created,archived FROM posts WHERE goal=$1 ORDER BY id DESC', [
    goal.id,
  ]);
  res.render('community', { goal, people: await runners(goal), milestones, mine });
});
social.post('/community', async (req, res) => {
  const uid = req.session.uid!,
    action = z
      .enum(['visibility', 'publish', 'delete', 'follow', 'dismiss', 'unfollow', 'remove', 'restore'])
      .parse(req.body.action);
  await transaction(async (db) => {
    const gid = id.parse(req.body.goal);
    const locked = await rows(
      'SELECT id FROM goals WHERE athlete=$1 AND id=$2 AND active FOR UPDATE',
      [uid, gid],
      db,
    );
    if (!locked.length) throw new Problem('Goal changed. Reload the page.', 409);
    const g = await active(uid, db);
    if (action === 'visibility') {
      const discover = req.body.discover === 'yes';
      await db.query('UPDATE goals SET discover=$2,sharing=$3 WHERE id=$1', [
        gid,
        discover,
        discover && req.body.sharing === 'yes',
      ]);
      return;
    }
    if (action === 'delete') {
      await db.query('DELETE FROM posts WHERE goal=$1 AND id=$2', [gid, id.parse(req.body.post)]);
      return;
    }
    if (action === 'publish') {
      if (!g.sharing || !g.discover) throw new Problem('Enable sharing to post.', 403);
      await db.query('INSERT INTO posts(goal,milestone) VALUES($1,$2)', [
        gid,
        z.enum(milestones).parse(req.body.milestone),
      ]);
      return;
    }
    const other = (await runners(g, db)).find((r) => r.id === id.parse(req.body.other));
    if (!other) throw new Problem('Runner unavailable', 404);
    if (action === 'remove') {
      await db.query(
        "UPDATE connections_social SET state='removed' WHERE viewer=$1 AND author=$2 AND state='following'",
        [other.id, gid],
      );
      return;
    }
    if (action === 'restore') {
      await db.query("DELETE FROM connections_social WHERE viewer=$1 AND author=$2 AND state='removed'", [
        other.id,
        gid,
      ]);
      return;
    }
    if (action === 'unfollow') {
      await db.query("DELETE FROM connections_social WHERE viewer=$1 AND author=$2 AND state!='removed'", [
        gid,
        other.id,
      ]);
      return;
    }
    if (other.state === 'removed') throw new Problem('Follow unavailable', 403);
    await db.query(
      `INSERT INTO connections_social(viewer,author,state) VALUES($1,$2,$3)
 ON CONFLICT(viewer,author) DO UPDATE SET state=excluded.state WHERE connections_social.state!='removed'`,
      [gid, other.id, action === 'follow' ? 'following' : 'dismissed'],
    );
  });
  res.redirect(303, '/community');
});
export default social;
