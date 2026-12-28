// ----------------------------------------------------------------------
// Sharing questions out (question engine v2, 28 Dec 2026)
//
// The same rule is used at every level: subject -> topic -> chapter -> tag.
// Plain arithmetic only, no database, so it is easy to check.
//
// A node is one subject, topic, chapter or tag:
//   { key, weight, given, seen, room }
//   weight  size of its share (topic: number of chapters; chapter, tag: 1)
//   given   its questions already in the paper being built
//   seen    its questions the student attempted before
//   room    questions it can still give (only used where stated)
// ----------------------------------------------------------------------

const toWhole = (weight) => Math.round((Number(weight) || 0) * 100); // exam weights can be 0.5 or 1.25

function firstBy(list, ...scores) {
  let best = null;
  for (const x of list) {
    if (!best) { best = x; continue; }
    for (const score of scores) {
      const d = score(x) - score(best);
      if (d < 0) { best = x; break; }
      if (d > 0) break;
    }
  }
  return best;
}

// Shares n more questions out in proportion to the weights.
// Every node gets the whole part of its share of (already given + n). What is
// left over goes to the nodes the student has done least, for their size.
// Because `given` counts, a 100-question paper built in 4 batches of 25 ends
// up with the same split as one built in a single go.
// Returns Map(key -> how many of the n).
export function shareOut(n, nodes) {
  const out = new Map(nodes.map(x => [x.key, 0]));
  const list = nodes
    .map(x => ({ key: x.key, w: toWhole(x.weight), have: x.given || 0, seen: x.seen || 0, tie: Math.random() }))
    .filter(x => x.w > 0);
  if (n <= 0 || !list.length) return out;

  const weightSum = list.reduce((s, x) => s + x.w, 0);
  const total = n + list.reduce((s, x) => s + x.have, 0);
  const lifetime = (x) => (x.seen + x.have) / x.w;

  for (let i = 0; i < n; i++) {
    let next;
    const belowShare = list.filter(x => (x.have + 1) * weightSum <= total * x.w);
    if (belowShare.length) {
      next = firstBy(belowShare, x => x.have / x.w, lifetime, x => x.tie);
    } else {
      const canRoundUp = list.filter(x => x.have * weightSum < total * x.w);
      next = firstBy(canRoundUp.length ? canRoundUp : list, lifetime, x => x.tie);
    }
    next.have++;
    out.set(next.key, out.get(next.key) + 1);
  }
  return out;
}

// Places n more questions wherever there is still room: fewest in this paper
// first, then the ones the student has done least.
// Returns { take: Map(key -> count), left: how many found no place }.
export function fillRoom(n, nodes) {
  const take = new Map(nodes.map(x => [x.key, 0]));
  const list = nodes.map(x => ({
    key: x.key, w: toWhole(x.weight ?? 1) || 1, have: x.given || 0, seen: x.seen || 0, room: x.room || 0, tie: Math.random()
  }));
  let left = Math.max(0, n);
  while (left > 0) {
    const next = firstBy(list.filter(x => x.room > 0), x => x.have / x.w, x => (x.seen + x.have) / x.w, x => x.tie);
    if (!next) break;
    next.have++;
    next.room--;
    take.set(next.key, take.get(next.key) + 1);
    left--;
  }
  return { take, left };
}

// shareOut, but no node gets more than its room; what does not fit moves to
// the other nodes. Returns { take, left } like fillRoom.
export function shareOutWithRoom(n, nodes) {
  const share = shareOut(n, nodes);
  const take = new Map();
  let over = 0;
  for (const x of nodes) {
    const got = Math.min(share.get(x.key) || 0, x.room || 0);
    take.set(x.key, got);
    over += (share.get(x.key) || 0) - got;
  }
  if (!over) return { take, left: 0 };
  const more = fillRoom(over, nodes.map(x => ({
    ...x, given: (x.given || 0) + take.get(x.key), room: (x.room || 0) - take.get(x.key)
  })));
  for (const [key, k] of more.take) take.set(key, (take.get(key) || 0) + k);
  return { take, left: more.left };
}
