// The shared league database (Firebase): Google sign-in, claiming a member name, and live copies
// of everyone's picks and moves. app.js reads the copies through window.LeagueDB, so the rest of
// the app works the same as when everything was saved on one device.
//
// Collections:
//   members/{name}      { uid, displayName, claimedAt }   which Google account is which member
//   users/{uid}         { member }                        the reverse, so each account claims one name
//   picks/{week}-{name} { week, member, starters, nextUps, updatedAt, updatedBy }
//   transactions/{id}   a trade or pickup, as made by transactions.js
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js";
import { getFirestore, collection, doc, getDoc, onSnapshot, serverTimestamp, setDoc, updateDoc, writeBatch }
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const state = {
  user: null,          // the signed-in Google account, or null
  myMember: null,      // the member name this account claimed, or null
  claims: new Map(),   // member name -> { uid, displayName }
  picks: new Map(),    // "week-member" -> { starters, nextUps }
  transactions: [],    // every trade and pickup, oldest first
  ready: false,        // picks and transactions have loaded at least once
  error: null          // a plain-language reason the database can't be used, or null
};
const listeners = [];
let unsubscribeLeague = [];
let unsubscribeMembers = () => {};

const notify = () => listeners.forEach(fn => fn());

// Turns a database error into what to do about it.
function explain(err) {
  const text = `${err.code || ""} ${err.message || ""}`;
  if (/permission-denied|insufficient permissions/i.test(text)) {
    return "The league database refused access. Make sure the security rules from firestore.rules are published (Firestore Database → Rules → Publish).";
  }
  if (/not-found|does not exist|NOT_FOUND|failed-precondition/i.test(text)) {
    return "The league database hasn't been created yet. In Firebase, open Build → Firestore Database → Create database.";
  }
  return `The league database had a problem: ${err.message || err.code || err}`;
}
function fail(err) {
  console.error(err);
  state.error = explain(err);
  notify();
}
const when = t => t.proposedAt || t.at || "";

// Picks and moves are only readable once this account has claimed a member, so their live
// copies start after the claim is known.
function listenToLeague() {
  unsubscribeLeague.forEach(stop => stop());
  let loaded = 0;
  const markLoaded = () => { if (++loaded === 2) state.ready = true; };
  unsubscribeLeague = [
    onSnapshot(collection(db, "picks"), snap => {
      state.picks = new Map(snap.docs.map(d => [d.id, { starters: d.data().starters || [], nextUps: d.data().nextUps || [] }]));
      if (!state.ready) markLoaded();
      notify();
    }, fail),
    onSnapshot(collection(db, "transactions"), snap => {
      state.transactions = snap.docs.map(d => d.data()).sort((a, b) => when(a).localeCompare(when(b)));
      if (!state.ready) markLoaded();
      notify();
    }, fail)
  ];
}

onAuthStateChanged(auth, async user => {
  state.user = user;
  state.myMember = null;
  state.ready = false;
  state.error = null;
  unsubscribeLeague.forEach(stop => stop());
  unsubscribeLeague = [];
  unsubscribeMembers();
  unsubscribeMembers = () => {};
  if (user) {
    unsubscribeMembers = onSnapshot(collection(db, "members"), snap => {
      state.claims = new Map(snap.docs.map(d => [d.id, d.data()]));
      const mine = [...state.claims].find(([, c]) => c.uid === user.uid);
      const claimedNow = mine ? mine[0] : null;
      if (claimedNow && claimedNow !== state.myMember) { state.myMember = claimedNow; listenToLeague(); }
      notify();
    }, fail);
    notify(); // show "Who are you?" now, even before the database answers
    try {
      const me = await getDoc(doc(db, "users", user.uid));
      if (me.exists()) { state.myMember = me.data().member; listenToLeague(); }
    } catch (err) {
      fail(err);
      return;
    }
  }
  notify();
});

window.LeagueDB = {
  state,
  onChange(fn) { listeners.push(fn); },

  async signIn() {
    const provider = new GoogleAuthProvider();
    try {
      await signInWithPopup(auth, provider);
    } catch (err) {
      // Some browsers block pop-ups; going to Google's page and back works there.
      if (err.code === "auth/popup-blocked" || err.code === "auth/operation-not-supported-in-this-environment") {
        await signInWithRedirect(auth, provider);
      } else if (err.code !== "auth/popup-closed-by-user" && err.code !== "auth/cancelled-popup-request") {
        throw err;
      }
    }
  },
  signOut: () => signOut(auth),

  // Claims a member name for this Google account, once. The rules refuse a name that's taken
  // and an account that already has one.
  async claim(name) {
    const batch = writeBatch(db);
    batch.set(doc(db, "members", name), { uid: state.user.uid, displayName: state.user.displayName || "", claimedAt: serverTimestamp() });
    batch.set(doc(db, "users", state.user.uid), { member: name });
    await batch.commit();
    state.myMember = name;
    listenToLeague();
    notify();
  },

  picksFor: (week, member) => state.picks.get(`${week}-${member}`) || null,

  savePicks(week, member, picks) {
    state.picks.set(`${week}-${member}`, picks); // shown right away; the live copy confirms it
    notify();
    return setDoc(doc(db, "picks", `${week}-${member}`),
      { week, member, starters: picks.starters, nextUps: picks.nextUps, updatedAt: serverTimestamp(), updatedBy: state.user.uid });
  },

  // Saves a new list of transactions: new ones are created, and a trade whose answer changed is updated.
  saveTransactions(next) {
    const before = new Map(state.transactions.map(t => [t.id, t]));
    const writes = next.map(t => {
      const old = before.get(t.id);
      if (!old) return setDoc(doc(db, "transactions", t.id), { ...t, createdBy: state.user.uid });
      if (old.status !== t.status) return updateDoc(doc(db, "transactions", t.id), { status: t.status, decidedAt: t.decidedAt });
      return null;
    }).filter(Boolean);
    state.transactions = next;
    notify();
    return Promise.all(writes);
  }
};

window.startLeagueApp?.();
