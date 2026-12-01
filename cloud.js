/* =========================================================
   旅費メモ - cloud.js
   Google アカウントでログインして、旅行データをクラウド（Firebase）で保存・共有する【任意機能】
   ・firebase-config.js に Firebase の設定を入れたときだけ有効になる（未設定なら何もしない）
   ・認証：Google ログイン
   ・保存先：Firestore
       trips/{旅行ID}                   旅行データ（参加者だけが読み書きできる）
       trips/{旅行ID}/receipts/{画像ID}  レシート画像（「ずっと保存」にしたものだけ。参加者だけが読める）
       invites/{トークン}               招待リンク（リンクを知っている人が1件だけ読める）
       users/{uid}                      プロフィール（本人だけ）
   ・複数人が同時に編集しても消えないよう、「前回の同期時点／この端末／クラウド」の3つを比べて統合する（merge）
   ・Google Drive（任意）：自分のドライブに、レシート画像と旅行データのバックアップを保存する
   ・common.js のあとに読み込む（旅行ページは common.js が自動で読み込む）
========================================================= */
const Cloud = (function(){
  const SDK = 'https://www.gstatic.com/firebasejs/10.14.1/';
  const BASE_PREFIX = 'tabihimemo:base:';          // 旅行IDごとの「前回の同期時点の内容」
  const BOUND_KEY   = 'tabihimemo:cloudUid';       // この端末のデータが、どのアカウントのものか
  const SYNC_KEY    = 'tabihimemo:lastSync';
  const DRIVE_KEY   = 'tabihimemo:drive';
  const LEGACY_PREFIX = 'tabihimemo:legacyDone:';
  const MAX_TRIP_BYTES = 900 * 1024;               // Firestore の1ドキュメントは約1MBまで
  const MAX_RECEIPT_BYTES = 700 * 1024;            // base64 にすると約1.33倍になるため
  const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  const DRIVE_API = 'https://www.googleapis.com/drive/v3/';
  const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3/files';

  let fb = null, remote = null, user = null, unsub = null;
  let ready = false, busy = false, inSync = false, message = '', timer = null, started = false;
  let googleBusy = false, chain = Promise.resolve(), pendingAgain = false;
  const listeners = [], appliedListeners = [];

  const ls = {
    get(k){ try{ return localStorage.getItem(k); }catch(e){ return null; } },
    set(k, v){ try{ localStorage.setItem(k, v); }catch(e){} },
    del(k){ try{ localStorage.removeItem(k); }catch(e){} }
  };
  try{ window.__cloudUid = ls.get(BOUND_KEY) || null; }catch(e){}      // 前回ログインしたアカウント（オフラインでも「自分」を判別するため）
  const config = ()=> (window.FIREBASE_CONFIG && window.FIREBASE_CONFIG.apiKey && !/^YOUR/i.test(window.FIREBASE_CONFIG.apiKey)) ? window.FIREBASE_CONFIG : null;
  const configured = ()=> !!config() || !!remote;
  const emit = ()=> listeners.forEach(fn=>{ try{ fn(); }catch(e){ console.error(e); } });
  const setMessage = (m)=>{ message = m || ''; emit(); };
  const enqueue = (fn)=>{ const p = chain.then(fn, fn); chain = p.catch(()=>{}); return p; };   // 同期の処理は1つずつ順番に行う

  /* =========================================================
     統合（merge）: 前回の同期時点(base)・この端末(local)・クラウド(remote) の3つを比べる
     ・片方だけが変えた項目 → その変更を採用
     ・両方が変えた項目 → オブジェクトは項目ごとに、id付きの配列（実費・参加者など）は1件ずつ統合
     ・同じ値を両方が変えた場合（競合）→ この端末の値を優先
     ・片方が削除し、もう片方が編集した → 編集を残す
     Firebase に依存しない純粋な関数（テスト用に公開）
  ========================================================= */
  const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
  const clone = v => v === undefined ? undefined : JSON.parse(JSON.stringify(v));
  function stable(v){
    if(Array.isArray(v)) return v.map(stable);
    if(isObj(v)){ const o = {}; Object.keys(v).sort().forEach(k=>{ if(v[k] !== undefined) o[k] = stable(v[k]); }); return o; }
    return v;
  }
  const eq = (a, b)=> JSON.stringify(stable(a)) === JSON.stringify(stable(b));
  const contentOf = t => { const c = clone(t) || {}; delete c.updatedAt; return c; };
  const contentEq = (a, b)=> eq(contentOf(a), contentOf(b));
  const idArray = a => Array.isArray(a) && a.every(x=> isObj(x) && typeof x.id === 'string');

  function mergeIdArrays(b, l, r, key){
    const B = new Map(b.map(x=> [x.id, x])), L = new Map(l.map(x=> [x.id, x])), R = new Map(r.map(x=> [x.id, x]));
    const order = [];
    l.forEach(x=> order.push(x.id)); r.forEach(x=>{ if(!L.has(x.id)) order.push(x.id); });
    const out = [];
    order.forEach(id=>{
      const inL = L.has(id), inR = R.has(id), inB = B.has(id);
      if(inL && inR){ out.push(mergeValue(B.get(id), L.get(id), R.get(id), key)); return; }
      if(inL){            // クラウドには無い
        if(inB && eq(B.get(id), L.get(id))) return;      // 誰かが削除し、こちらは変えていない → 削除
        out.push(clone(L.get(id))); return;               // こちらが追加した／こちらだけ編集した → 残す
      }
      if(inB && eq(B.get(id), R.get(id))) return;        // こちらが削除し、相手は変えていない → 削除
      out.push(clone(R.get(id)));                         // 相手が追加した／相手だけ編集した → 残す
    });
    if(key === 'notificationHistory'){                    // 通知は、同じ内容を重ねず、新しい順に最大200件
      const seen = new Set(), uniq = [];
      out.forEach(n=>{ const k = n.key || n.id; if(seen.has(k)) return; seen.add(k); uniq.push(n); });
      uniq.sort((a, c)=> String(c.createdAt || '').localeCompare(String(a.createdAt || '')));
      return uniq.slice(0, 200);
    }
    return out;
  }
  function mergeValue(b, l, r, key){
    if(eq(l, r)) return clone(l);
    if(eq(b, l)) return clone(r);
    if(eq(b, r)) return clone(l);
    if(isObj(l) && isObj(r)){
      const bb = isObj(b) ? b : {};
      const out = {};
      new Set([...Object.keys(l), ...Object.keys(r)]).forEach(k=>{
        const inL = k in l, inR = k in r, inB = k in bb;
        if(inL && inR){ out[k] = mergeValue(bb[k], l[k], r[k], k); return; }
        if(inL){ if(inB && eq(bb[k], l[k])) return; out[k] = clone(l[k]); return; }
        if(inB && eq(bb[k], r[k])) return; out[k] = clone(r[k]);
      });
      return out;
    }
    if(Array.isArray(l) && Array.isArray(r) && idArray(l) && idArray(r)) return mergeIdArrays(idArray(b) ? b : [], l, r, key);
    return clone(l);          // 数値・文字列・id のない配列を両方が変えた → この端末の値
  }
  function mergeTrips(base, local, remoteTrip){
    const merged = mergeValue(base ? base : {}, local, remoteTrip, '');
    merged.updatedAt = Math.max(Number(local.updatedAt) || 0, Number(remoteTrip.updatedAt) || 0);
    return merged;
  }

  /* =========================================================
     この端末の状態に反映する
  ========================================================= */
  function replaceInPlace(dst, src){ Object.keys(dst).forEach(k=> delete dst[k]); Object.assign(dst, clone(src)); }
  const getBase = id => { const s = ls.get(BASE_PREFIX + id); if(!s) return null; try{ return JSON.parse(s); }catch(e){ return null; } };
  const setBase = (id, t)=> ls.set(BASE_PREFIX + id, JSON.stringify(t));
  const myUid = ()=> user ? user.uid : null;

  // 画面が持っている旅行オブジェクトは差し替えず、中身だけを書き換える（編集中のページが古い参照を持ち続けないように）
  function applyTrip(id, trip){
    const t = clone(trip); t.id = id; normalizeTrip(t);
    let target = state.trips.find(x=> x.id === id);
    if(target) replaceInPlace(target, t); else { target = t; state.trips.unshift(t); }
    __hashes[id] = tripHash(target); __knownIds.add(id); delete state.deletedTrips[id];
    setBase(id, target);
    return target;
  }
  function removeLocalTrip(id){
    state.trips = state.trips.filter(x=> x.id !== id);
    __knownIds.delete(id); delete __hashes[id]; delete state.deletedTrips[id]; ls.del(BASE_PREFIX + id);
    if(state.currentTripId === id) state.currentTripId = null;
  }
  async function persist(){ inSync = true; try{ await saveState(); } finally { inSync = false; } }
  const notifyApplied = (kind, id)=> appliedListeners.forEach(fn=>{ try{ fn(kind, id); }catch(e){ console.error(e); } });

  // 自分の参加者情報に、アカウントの識別子（uid）を記録する（本人の判定と、メンバー管理に使う）
  function stampMyUid(trip){
    if(!user) return;
    const meId = currentMemberId(trip);
    const m = (trip.members || []).find(x=> x.id === meId);
    if(m && !m.uid) m.uid = user.uid;
  }

  /* =========================================================
     旅行1件の同期
  ========================================================= */
  async function syncTrip(id, hint){
    if(!user || !remote) throw new Error('ログインしていません');
    const local = findTrip(id);
    if(local) stampMyUid(local);
    const base = getBase(id);
    let r = hint || null;

    // クラウドの内容が分かっていて、通信しなくても済む場合
    if(r && !r.deleted){
      let rt = null; try{ rt = JSON.parse(r.json); }catch(e){}
      if(rt){
        if(!local){ applyTrip(id, rt); await persist(); notifyApplied('added', id); return 'down'; }
        if(base && contentEq(local, base)){
          if(contentEq(rt, base)) return 'same';
          const before = tripHash(local);
          if(tripHash(local) === before){ applyTrip(id, rt); await persist(); notifyApplied('updated', id); return 'down'; }
        }
      }
    }
    if(r && r.deleted){
      if(local){ removeLocalTrip(id); await persist(); notifyApplied('deleted', id); }
      return 'deleted';
    }

    // 通信して統合する（トランザクションで、他の人の書き込みと取り違えない）
    const snapshot = local ? clone(local) : null, snapHash = local ? tripHash(local) : null;
    const res = await remote.updateTrip(id, doc=>{
      if(!doc){
        if(!snapshot) return { result: { none: true } };
        const json = JSON.stringify(snapshot);
        if(json.length > MAX_TRIP_BYTES) return { result: { tooBig: true } };
        return { write: { create: true, ownerUid: user.uid, memberUids: [user.uid], json, updatedAt: snapshot.updatedAt || Date.now(), rev: 1, deleted: false }, result: { merged: snapshot, created: true } };
      }
      if(doc.deleted) return { result: { deleted: true } };
      let rt; try{ rt = JSON.parse(doc.json); }catch(e){ return { result: { bad: true } }; }
      if(!snapshot) return { result: { merged: rt } };
      const merged = mergeTrips(base, snapshot, rt);
      if(contentEq(merged, rt)) return { result: { merged } };
      const json = JSON.stringify(merged);
      if(json.length > MAX_TRIP_BYTES) return { result: { tooBig: true, merged } };
      return { write: { json, updatedAt: merged.updatedAt, rev: (doc.rev || 0) + 1 }, result: { merged } };
    });

    if(res.tooBig) throw new Error('旅行データが大きすぎて、クラウドに保存できません（レシート画像は旅行データに含まれません。実費の件数が多すぎる可能性があります）');
    if(res.deleted){ if(findTrip(id)){ removeLocalTrip(id); await persist(); notifyApplied('deleted', id); } return 'deleted'; }
    if(!res.merged) return 'none';
    const cur = findTrip(id);
    if(cur && snapHash !== null && tripHash(cur) !== snapHash){ pendingAgain = true; return 'busy'; }   // 同期中に編集された → 次の同期でやり直す
    if(!cur || !contentEq(cur, res.merged)){
      applyTrip(id, res.merged); await persist(); notifyApplied(cur ? 'updated' : 'added', id);
    } else { setBase(id, cur); }
    return res.created ? 'created' : 'synced';
  }

  /* =========================================================
     全体の同期
  ========================================================= */
  async function importLegacy(){
    // 以前の保存場所（users/{uid}/trips）にあった旅行を、この端末に取り込む（1回だけ）
    const key = LEGACY_PREFIX + user.uid;
    if(ls.get(key)) return;
    try{
      const docs = await remote.listLegacyTrips();
      docs.forEach(d=>{
        if(d.deleted || !d.json || findTrip(d.id) || state.deletedTrips[d.id]) return;
        try{ const t = JSON.parse(d.json); t.id = d.id; normalizeTrip(t); state.trips.unshift(t); __knownIds.add(d.id); }catch(e){}
      });
      ls.set(key, '1');
    }catch(e){ console.warn('以前のデータの取り込みをスキップしました', e); }
  }

  async function syncAll(){
    if(!user || !remote) throw new Error('ログインしていません');
    busy = true; emit();
    const result = { up: 0, down: 0, removed: 0, errors: [] };
    try{
      await importLegacy();
      const docs = await remote.listMyTrips();
      const R = new Map(docs.map(d=> [d.id, d]));
      const ids = new Set([...state.trips.map(t=> t.id), ...docs.map(d=> d.id), ...Object.keys(state.deletedTrips || {})]);
      for(const id of ids){
        try{
          const local = findTrip(id), r = R.get(id), tomb = (state.deletedTrips || {})[id];
          if(!local && tomb){                                    // この端末で削除した旅行
            if(r && !r.deleted){ if(r.ownerUid === user.uid) await remote.softDelete(id); else await remote.leaveTrip(id, user.uid); }
            delete state.deletedTrips[id]; ls.del(BASE_PREFIX + id); continue;
          }
          if(!local && !r) continue;
          if(local && !r && getBase(id)){                        // 以前は同期できていたのに見えなくなった → 参加者から外された
            removeLocalTrip(id); result.removed++; notifyApplied('removed', id); continue;
          }
          const kind = await syncTrip(id, r || null);
          if(kind === 'down') result.down++; else if(kind === 'created' || kind === 'synced') result.up++;
        }catch(e){ console.error(e); result.errors.push(explainError(e)); }
      }
      await syncProfile();
      await syncReceipts();
      await persist();
      ls.set(SYNC_KEY, String(Date.now()));
      message = result.errors.length ? ('同期しました。ただし一部でエラーがありました：' + result.errors[0]) : '同期しました';
      await runDriveTasks();
      return result;
    }catch(e){
      console.error(e); message = explainError(e); throw e;
    } finally { busy = false; emit(); }
  }

  // 保存のたびに呼ぶ軽い同期: この端末で変更した旅行だけを送る
  async function syncChanged(){
    if(!user || !remote) return;
    busy = true; emit();
    try{
      for(const t of state.trips.slice()){
        const base = getBase(t.id);
        if(!base || !contentEq(t, base)){ try{ await syncTrip(t.id, null); }catch(e){ console.error(e); message = explainError(e); } }
      }
      for(const id of Object.keys(state.deletedTrips || {})){
        if(findTrip(id)) continue;
        try{
          const meta = await remote.getTripMeta(id);
          if(meta && !meta.deleted){ if(meta.ownerUid === user.uid) await remote.softDelete(id); else await remote.leaveTrip(id, user.uid); }
          delete state.deletedTrips[id]; ls.del(BASE_PREFIX + id);
        }catch(e){ console.error(e); }
      }
      await syncReceipts();
      await persist();
      ls.set(SYNC_KEY, String(Date.now()));
      if(!message || /同期に失敗|エラー/.test(message)) message = '同期しました';
      await runDriveTasks();
    } finally { busy = false; emit(); if(pendingAgain){ pendingAgain = false; scheduleSync(); } }
  }

  async function syncNow(){
    if(!user || !remote) throw new Error('ログインしていません');
    return enqueue(()=> syncAll());
  }
  function scheduleSync(){
    if(!user || !remote || inSync) return;
    clearTimeout(timer); timer = setTimeout(()=>{ enqueue(()=> syncChanged()).catch(()=>{}); }, 3000);
  }

  // クラウド側の変更の通知（他の参加者が更新したとき）
  function onRemoteChange(type, id, data){
    enqueue(async ()=>{
      try{
        if(type === 'removed'){
          if(findTrip(id) && getBase(id)){ removeLocalTrip(id); await persist(); notifyApplied('removed', id); emit(); }
          return;
        }
        await syncTrip(id, Object.assign({ id }, data));
        emit();
      }catch(e){ console.error(e); }
    }).catch(()=>{});
  }

  async function syncProfile(){
    const rp = await remote.getProfile();
    if(!state.profile && rp && rp.profileJson){ try{ state.profile = JSON.parse(rp.profileJson); }catch(e){} }
    else if(state.profile){
      const pj = JSON.stringify(state.profile);
      if(!rp || rp.profileJson !== pj) await remote.putProfile({ profileJson: pj, email: user.email || '', updatedAt: Date.now() });
    }
  }

  /* =========================================================
     レシート画像のクラウド同期（「ずっと保存」にした画像だけ。一時保存の画像は送らない）
     ・旅行データ側の実費に receiptCloud:true を付けて、他の端末・参加者が「取りに行ける画像」を判別する
  ========================================================= */
  async function shrinkBlob(blob){
    if(blob.size <= MAX_RECEIPT_BYTES) return blob;
    try{
      const bmp = await createImageBitmap(blob);
      for(const [side, q] of [[1400, 0.7], [1100, 0.6], [900, 0.5]]){
        const s = Math.min(1, side / Math.max(bmp.width, bmp.height));
        const c = document.createElement('canvas'); c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
        c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
        const out = await new Promise(res=> c.toBlob(res, 'image/jpeg', q));
        if(out && out.size <= MAX_RECEIPT_BYTES) return out;
      }
    }catch(e){}
    return null;
  }
  async function syncReceipts(){
    let changedTrips = [];
    for(const t of state.trips){
      let changed = false;
      for(const ex of (t.expenses || [])){
        if(!ex.receiptId || ex.receiptTemp) continue;
        try{
          const have = await idbGet(ex.receiptId);
          if(ex.receiptCloud){
            if(!have){                                            // 他の人・他の端末が保存した画像を取り込む
              const d = await remote.getReceipt(t.id, ex.receiptId);
              if(d && d.data) await idbPut(ex.receiptId, dataURLToBlob('data:' + (d.mime || 'image/jpeg') + ';base64,' + d.data));
            }
          } else if(have){                                        // この端末にだけある画像をクラウドへ
            const small = await shrinkBlob(have);
            if(!small) continue;
            const dataUrl = await blobToDataURL(small);
            await remote.putReceipt(t.id, ex.receiptId, { data: dataUrl.split(',')[1], mime: small.type || 'image/jpeg', size: small.size, createdBy: user.uid, createdAt: Date.now() });
            ex.receiptCloud = true; changed = true;
          }
        }catch(e){ console.warn('レシート画像の同期に失敗しました', e); }
      }
      if(changed) changedTrips.push(t.id);
    }
    if(changedTrips.length){                                       // receiptCloud の印を、他の人にも伝える
      await persist();
      for(const id of changedTrips){ try{ await syncTrip(id, null); }catch(e){ console.error(e); } }
    }
  }

  /* =========================================================
     招待・参加者の管理
  ========================================================= */
  function randomToken(){
    const a = new Uint8Array(24);
    (window.crypto || window.msCrypto).getRandomValues(a);
    return Array.from(a, n=> n.toString(16).padStart(2, '0')).join('');
  }
  const inviteUrl = token => location.origin + location.pathname.replace(/[^/]*$/, '') + 'index.html?join=' + token;

  // 旅行を共有する（招待リンクを発行する）。まだクラウドに無い旅行は、先にクラウドへ保存する
  async function createInvite(trip, days){
    if(!user || !remote) throw new Error('ログインしていません');
    if(!isOwner(trip, currentMemberId(trip))) throw new Error('招待リンクを発行できるのは、旅行を作った人（オーナー）だけです');
    await enqueue(()=> syncTrip(trip.id, null));
    const token = randomToken();
    const expiresAt = Date.now() + (Number(days) || 7) * 864e5;
    await remote.createInvite(token, { tripId: trip.id, ownerUid: user.uid, expiresAt, active: true, createdAt: Date.now() });
    if(trip.shareInvite && trip.shareInvite.token){ try{ await remote.setInviteActive(trip.shareInvite.token, false); }catch(e){} }   // 古いリンクは無効にする
    trip.shareInvite = { token, expiresAt };
    await saveState();
    return { token, url: inviteUrl(token), expiresAt };
  }
  async function revokeInvite(trip){
    if(!user || !remote) throw new Error('ログインしていません');
    if(trip.shareInvite && trip.shareInvite.token){ await remote.setInviteActive(trip.shareInvite.token, false); }
    trip.shareInvite = null;
    await saveState();
  }

  // 招待リンクから参加する
  async function joinByToken(token){
    if(!user || !remote) throw new Error('ログインしていません');
    if(!/^[0-9a-f]{32,64}$/.test(token || '')) throw new Error('招待リンクの形式が正しくありません');
    const inv = await remote.getInvite(token);
    if(!inv) throw new Error('この招待リンクは存在しないか、取り消されています');
    if(!inv.active) throw new Error('この招待リンクは取り消されました。招待した人に新しいリンクを教えてもらってください');
    if(inv.expiresAt && Date.now() > inv.expiresAt) throw new Error('この招待リンクは有効期限が切れています。招待した人に新しいリンクを教えてもらってください');
    await remote.joinTrip(inv.tripId, token, user.uid);
    const doc = await remote.getTrip(inv.tripId);
    if(!doc || doc.deleted) throw new Error('この旅行は削除されています');
    const trip = JSON.parse(doc.json);
    const remoteCopy = clone(trip); remoteCopy.id = inv.tripId; normalizeTrip(remoteCopy);
    trip.members = Array.isArray(trip.members) ? trip.members : [];
    let me = trip.members.find(m=> m.uid === user.uid);
    if(!me){                                                          // 自分の参加者情報を追加する
      let name = (state.profile && state.profile.name) || (user.displayName || 'ゲスト');
      const names = new Set(trip.members.map(m=> m.name));
      if(names.has(name)){ let n = 2; while(names.has(name + n)) n++; name = name + n; }
      me = { id: uid('mem'), name, owner: false, uid: user.uid, drink: !!(state.profile && state.profile.drink) };
      trip.members.push(me);
    }
    trip.updatedAt = Date.now();
    applyTrip(inv.tripId, trip);
    setBase(inv.tripId, remoteCopy);                                   // 「前回の同期時点」はクラウドの内容にして、自分の参加が差分として送られるようにする
    state.myMemberByTrip = state.myMemberByTrip || {};
    state.myMemberByTrip[inv.tripId] = me.id;
    await persist();
    await enqueue(()=> syncTrip(inv.tripId, null));                   // 自分が参加したことを、他の参加者にも伝える
    notifyApplied('added', inv.tripId); emit();
    return inv.tripId;
  }

  // オーナーが参加者を外す（その人はこの旅行を見られなくなる）
  async function removeMember(trip, member){
    if(!user || !remote) throw new Error('ログインしていません');
    if(member.uid){ await remote.removeMemberUid(trip.id, member.uid); }
  }
  // 参加者が、共有から抜ける（自分の端末から旅行を削除する）
  async function leaveTrip(tripId){
    if(!user || !remote) throw new Error('ログインしていません');
    await remote.leaveTrip(tripId, user.uid);
  }

  /* =========================================================
     Google Drive（任意）: 自分のドライブに、レシート画像と旅行データのバックアップを保存する
     ・このアプリが作ったファイルだけを読み書きできる権限（drive.file）で接続する
     ・接続の許可は約1時間で切れるため、切れたら「接続する」を押して更新する
  ========================================================= */
  function driveGet(){
    let d = {}; try{ d = JSON.parse(ls.get(DRIVE_KEY) || '{}') || {}; }catch(e){}
    return Object.assign({ receipts: false, backup: false, token: '', exp: 0, folders: {}, files: {}, backupHash: {}, backupAt: {} }, d);
  }
  const driveSet = d => ls.set(DRIVE_KEY, JSON.stringify(d));
  const driveToken = ()=>{ const d = driveGet(); return d.token && d.exp > Date.now() + 60000 ? d.token : null; };
  const driveSafe = s => String(s || '').replace(/[\\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
  let driveMessage = '';

  async function driveConnect(){
    if(!user) throw new Error('ログインしていません');
    await init();
    const { authM } = fb;
    const provider = new authM.GoogleAuthProvider();
    provider.addScope(DRIVE_SCOPE);
    provider.setCustomParameters({ login_hint: user.email || '' });
    const result = await authM.reauthenticateWithPopup(fb.auth.currentUser || user, provider);
    const cred = authM.GoogleAuthProvider.credentialFromResult(result);
    if(!cred || !cred.accessToken) throw new Error('Google Drive の許可を取得できませんでした');
    const d = driveGet(); d.token = cred.accessToken; d.exp = Date.now() + 55 * 60 * 1000; driveSet(d);
    driveMessage = 'Google Drive に接続しました'; emit();
  }
  async function driveFetch(url, opts){
    const token = driveToken();
    if(!token) throw Object.assign(new Error('Google Drive との接続が切れています'), { code: 'drive/expired' });
    const res = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: 'Bearer ' + token }, (opts && opts.headers) || {}) }));
    if(res.status === 401){ const d = driveGet(); d.token = ''; d.exp = 0; driveSet(d); throw Object.assign(new Error('Google Drive との接続が切れています'), { code: 'drive/expired' }); }
    if(!res.ok){
      let detail = ''; try{ detail = (await res.json()).error.message; }catch(e){}
      if(res.status === 403 && /not been used|disabled|enable/i.test(detail)) throw Object.assign(new Error('Google Drive API が有効になっていません（Google Cloud コンソールで「Google Drive API」を有効にしてください）'), { code: 'drive/api-disabled' });
      throw Object.assign(new Error('Google Drive のエラー（' + res.status + '）' + detail), { code: 'drive/http-' + res.status });
    }
    return res;
  }
  async function driveFindOrCreateFolder(name, parentId){
    const d = driveGet(); const cacheKey = (parentId || 'root') + '/' + name;
    if(d.folders[cacheKey]) return d.folders[cacheKey];
    const q = `name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and trashed=false` + (parentId ? ` and '${parentId}' in parents` : '');
    const found = await (await driveFetch(DRIVE_API + 'files?fields=files(id,name)&q=' + encodeURIComponent(q))).json();
    let id = found.files && found.files[0] && found.files[0].id;
    if(!id){
      const made = await (await driveFetch(DRIVE_API + 'files?fields=id', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : undefined }) })).json();
      id = made.id;
    }
    const d2 = driveGet(); d2.folders[cacheKey] = id; driveSet(d2);
    return id;
  }
  async function driveTripFolder(trip){
    const root = await driveFindOrCreateFolder('旅費メモ', null);
    return driveFindOrCreateFolder(`${driveSafe(trip.title) || '旅行'}（${trip.id.slice(-4)}）`, root);
  }
  // メタデータ＋本体を1回で送る（multipart）
  async function driveUpload(meta, blob, existingId){
    const boundary = 'tabihimemo' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${boundary}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${boundary}--`
    ]);
    const url = existingId ? `${DRIVE_UPLOAD}/${existingId}?uploadType=multipart&fields=id` : `${DRIVE_UPLOAD}?uploadType=multipart&fields=id`;
    const res = await driveFetch(url, { method: existingId ? 'PATCH' : 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary }, body });
    return (await res.json()).id;
  }
  async function driveSaveReceipts(){
    const d0 = driveGet(); let n = 0;
    for(const t of state.trips){
      for(const ex of (t.expenses || [])){
        const d = driveGet();
        if(!ex.receiptId || ex.receiptTemp || d.files['r:' + ex.receiptId]) continue;
        const blob = await idbGet(ex.receiptId); if(!blob) continue;
        const folder = await driveTripFolder(t);
        const ext = /png/.test(blob.type) ? 'png' : 'jpg';
        const name = driveSafe(`${ex.date || ''}_${ex.memo || 'レシート'}_${ex.actual}円`) + `_${ex.receiptId.slice(-4)}.${ext}`;
        const id = await driveUpload({ name, parents: [folder], appProperties: { receiptId: ex.receiptId, tripId: t.id } }, blob);
        const d2 = driveGet(); d2.files['r:' + ex.receiptId] = id; driveSet(d2); n++;
      }
    }
    return n;
  }
  async function driveBackupTrips(force){
    let n = 0;
    for(const t of state.trips){
      const d = driveGet();
      const h = String(tripHash(t));
      if(!force && d.backupHash[t.id] === h) continue;
      if(!force && Date.now() - (d.backupAt[t.id] || 0) < 60 * 1000) continue;       // 1分に1回まで
      const folder = await driveTripFolder(t);
      const payload = { app: 'tabihimemo', version: 1, exportedAt: new Date().toISOString(), profile: null, trips: [t], receipts: {} };
      const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
      const existing = d.files['b:' + t.id];
      let id;
      try{ id = await driveUpload({ name: '旅行データ（バックアップ）.json', parents: existing ? undefined : [folder], appProperties: { tripBackup: t.id } }, blob, existing); }
      catch(e){ if(existing && /http-404/.test(e.code || '')){ id = await driveUpload({ name: '旅行データ（バックアップ）.json', parents: [folder], appProperties: { tripBackup: t.id } }, blob); } else throw e; }
      const d2 = driveGet(); d2.files['b:' + t.id] = id; d2.backupHash[t.id] = h; d2.backupAt[t.id] = Date.now(); driveSet(d2); n++;
    }
    return n;
  }
  async function runDriveTasks(force){
    const d = driveGet();
    if(!d.receipts && !d.backup) return;
    if(!driveToken()){ driveMessage = 'Google Drive との接続が切れています。「接続する」を押すと、保存が再開されます'; return; }
    try{
      let a = 0, b = 0;
      if(d.receipts) a = await driveSaveReceipts();
      if(d.backup) b = await driveBackupTrips(force);
      driveMessage = (a || b) ? `Google Drive に保存しました（レシート${a}枚・バックアップ${b}件）` : (driveMessage && /保存しました/.test(driveMessage) ? driveMessage : '');
    }catch(e){ console.error(e); driveMessage = 'Google Drive：' + (e.message || e); }
  }
  async function setDriveOption(key, on){
    const d = driveGet(); d[key] = !!on; driveSet(d);
    if(on && !driveToken()){ try{ await driveConnect(); }catch(e){ d.receipts = key === 'receipts' ? false : d.receipts; d.backup = key === 'backup' ? false : d.backup; driveSet(Object.assign(driveGet(), { [key]: false })); throw e; } }
    if(on) await enqueue(()=> runDriveTasks(true)); emit();
  }

  /* =========================================================
     Firebase の準備・ログイン
  ========================================================= */
  async function init(){
    if(fb) return fb;
    if(!config()) throw new Error('Firebase の設定がありません（firebase-config.js）');
    const [appM, authM, fsM] = await Promise.all([
      import(SDK + 'firebase-app.js'), import(SDK + 'firebase-auth.js'), import(SDK + 'firebase-firestore.js')
    ]);
    const app = appM.initializeApp(config());
    fb = { app, authM, fsM, auth: authM.getAuth(app), db: fsM.getFirestore(app) };
    return fb;
  }

  // Firestore との実際のやり取り（テストでは、同じ形の疑似的なものに差し替える）
  function firestoreRemote(me){
    const { db, fsM } = fb;
    const T = id => fsM.doc(db, 'trips', id);
    const pick = (id, v)=> ({ id, ownerUid: v.ownerUid, memberUids: v.memberUids || [], json: v.json || '', updatedAt: v.updatedAt || 0, rev: v.rev || 0, deleted: !!v.deleted });
    const myQuery = ()=> fsM.query(fsM.collection(db, 'trips'), fsM.where('memberUids', 'array-contains', me));
    return {
      async listMyTrips(){ const s = await fsM.getDocs(myQuery()); return s.docs.map(d=> pick(d.id, d.data())); },
      async getTrip(id){ const s = await fsM.getDoc(T(id)); return s.exists() ? pick(id, s.data()) : null; },
      async getTripMeta(id){ try{ return await this.getTrip(id); }catch(e){ return null; } },
      async updateTrip(id, fn){
        return fsM.runTransaction(db, async tx=>{
          const s = await tx.get(T(id));
          const out = fn(s.exists() ? pick(id, s.data()) : null);
          if(out.write){
            if(out.write.create){ const w = Object.assign({}, out.write); delete w.create; tx.set(T(id), w); }
            else tx.update(T(id), out.write);
          }
          return out.result;
        });
      },
      async softDelete(id){ await fsM.updateDoc(T(id), { deleted: true, json: '', updatedAt: Date.now(), rev: fsM.increment(1) }); },
      async joinTrip(id, token, who){ await fsM.updateDoc(T(id), { memberUids: fsM.arrayUnion(who), joinToken: token }); },
      async leaveTrip(id, who){ await fsM.updateDoc(T(id), { memberUids: fsM.arrayRemove(who) }); },
      async removeMemberUid(id, who){ await fsM.updateDoc(T(id), { memberUids: fsM.arrayRemove(who) }); },
      async createInvite(token, v){ await fsM.setDoc(fsM.doc(db, 'invites', token), v); },
      async getInvite(token){ const s = await fsM.getDoc(fsM.doc(db, 'invites', token)); return s.exists() ? s.data() : null; },
      async setInviteActive(token, on){ await fsM.updateDoc(fsM.doc(db, 'invites', token), { active: !!on }); },
      async putReceipt(tripId, rid, v){ await fsM.setDoc(fsM.doc(db, 'trips', tripId, 'receipts', rid), v); },
      async getReceipt(tripId, rid){ const s = await fsM.getDoc(fsM.doc(db, 'trips', tripId, 'receipts', rid)); return s.exists() ? s.data() : null; },
      async getProfile(){ const s = await fsM.getDoc(fsM.doc(db, 'users', me)); return s.exists() ? s.data() : null; },
      async putProfile(v){ await fsM.setDoc(fsM.doc(db, 'users', me), v, { merge: true }); },
      async listLegacyTrips(){
        const s = await fsM.getDocs(fsM.collection(db, 'users', me, 'trips'));
        return s.docs.map(d=>{ const v = d.data(); return { id: d.id, deleted: !!v.deleted, json: v.json || '' }; });
      },
      subscribe(cb, onError){
        return fsM.onSnapshot(myQuery(), snap=>{
          snap.docChanges().forEach(ch=>{
            if(ch.doc.metadata.hasPendingWrites) return;               // 自分の書き込みの反映は無視する
            cb(ch.type, ch.doc.id, ch.type === 'removed' ? {} : pick(ch.doc.id, ch.doc.data()));
          });
        }, err=> onError && onError(err));
      }
    };
  }

  // Firebase のエラーを、原因と対処が分かる日本語にする（コードも末尾に表示して、原因を特定しやすくする）
  function explainError(e){
    const code = (e && e.code) || '';
    const tail = code ? `（${code}）` : '';
    const map = {
      'auth/network-request-failed': '通信に失敗しました。ネットワークを確認して、もう一度お試しください。',
      'auth/unauthorized-continue-uri': 'このサイトのドメインが Firebase の「承認済みドメイン」に登録されていません（Authentication → 設定 → 承認済みドメイン）。',
      'auth/unauthorized-domain': 'このサイトのドメインが Firebase の「承認済みドメイン」に登録されていません（Authentication → 設定 → 承認済みドメイン）。',
      'auth/operation-not-allowed': 'Firebase 側で、Google ログインが有効になっていません（Authentication → Sign-in method）。',
      'auth/quota-exceeded': 'ログインの利用回数が上限に達しました。しばらく待ってから、もう一度お試しください。',
      'auth/popup-blocked': 'ログイン画面（ポップアップ）がブラウザにブロックされました。このサイトのポップアップを許可して、もう一度お試しください。',
      'auth/popup-closed-by-user': 'ログイン画面が閉じられたため、中止しました。',
      'auth/cancelled-popup-request': 'ログイン画面がすでに開いています。そちらで操作してください。',
      'auth/user-mismatch': '別の Google アカウントが選ばれました。ログイン中のアカウントを選んでください。',
      'auth/too-many-requests': '短時間に試行しすぎました。しばらく待ってから、もう一度お試しください。',
      'auth/user-disabled': 'このアカウントは無効になっています。',
      'permission-denied': 'データの保存・共有が許可されていません。Firestore のルールが最新でない可能性があります（CLOUD_SETUP.md の「Firestore のルール」を貼り直してください）。招待で参加できない場合は、リンクが取り消された／期限切れの可能性もあります。',
      'failed-precondition': 'Firestore の設定が足りません。コンソールのエラー表示（インデックスなど）を確認してください。',
      'unavailable': 'クラウドに接続できません。ネットワークを確認して、もう一度お試しください。'
    };
    return (map[code] || ((e && e.message) ? e.message : String(e))) + (map[code] ? tail : '');
  }

  async function signInWithGoogle(){
    if(googleBusy) return;
    googleBusy = true; emit();
    try{
      await init();
      const { authM, auth } = fb;
      const provider = new authM.GoogleAuthProvider();
      provider.setCustomParameters({ prompt: 'select_account' });
      setMessage('Google のログイン画面を開いています…');
      await authM.signInWithPopup(auth, provider);
      try{ history.replaceState(null, '', location.pathname + location.search); }catch(_){}
      setMessage('ログインしました');
    }catch(e){ console.error(e); setMessage(explainError(e)); }
    finally{ googleBusy = false; emit(); }
  }
  async function logout(){
    if(unsub){ try{ unsub(); }catch(e){} unsub = null; }
    if(fb) await fb.authM.signOut(fb.auth);
    user = null; remote = null; window.__cloudUid = ls.get(BOUND_KEY) || null;
    message = 'ログアウトしました'; emit();
  }

  // ログインできたあとの処理
  async function onLogin(u){
    user = u; remote = firestoreRemote(u.uid); window.__cloudUid = u.uid; emit();
    const bound = ls.get(BOUND_KEY);
    if(bound && bound !== u.uid && (state.trips.length || state.profile)){
      const ok = confirm('この端末には、別の Google アカウントで使っていた旅行データが残っています。\n\nこのアカウントに同期（アップロード）しますか？\n\n［OK］同期する　／　［キャンセル］ログアウトする');
      if(!ok){ await logout(); return; }
    }
    ls.set(BOUND_KEY, u.uid);
    try{
      await enqueue(()=> syncAll());
      if(unsub){ try{ unsub(); }catch(e){} }
      unsub = remote.subscribe(onRemoteChange, err=>{ console.error(err); message = explainError(err); emit(); });
    }catch(e){ console.error(e); }
  }

  // ページを開いたときの開始処理（ログイン状態の復元）
  async function start(onChange){
    if(onChange) listeners.push(onChange);
    if(started) return; started = true;
    window.__afterSave = scheduleSync;
    if(!config()){ ready = true; emit(); return; }
    try{
      await init();
      const { authM, auth } = fb;
      authM.onAuthStateChanged(auth, async (u)=>{
        if(u){ ready = true; await onLogin(u); }
        else { user = null; remote = null; ready = true; emit(); }
        ready = true; emit();
      });
    }catch(e){ console.error(e); ready = true; message = explainError(e); emit(); }
  }

  /* =========================================================
     画面（旅行一覧に表示するカード）
  ========================================================= */
  function driveSection(){
    const d = driveGet(); const tok = driveToken();
    const left = tok ? Math.max(1, Math.round((d.exp - Date.now()) / 60000)) : 0;
    return `
      <div style="margin-top:18px;padding-top:14px;border-top:1px solid #e3dcc8;">
        <h3 style="margin:0 0 6px;font-size:15px;">Google Drive に保存（任意）</h3>
        <p class="muted" style="margin:0 0 8px;">自分の Google Drive に「旅費メモ」フォルダを作って保存します。ほかの参加者のドライブには保存されません。このアプリが作ったファイルしか読み書きしません。</p>
        <label style="display:flex;gap:6px;align-items:center;margin:6px 0;"><input type="checkbox" id="drive-receipts" ${d.receipts ? 'checked' : ''}> レシート画像を Google Drive にも保存する</label>
        <label style="display:flex;gap:6px;align-items:center;margin:6px 0;"><input type="checkbox" id="drive-backup" ${d.backup ? 'checked' : ''}> 旅行データを Google Drive に自動でバックアップする</label>
        <p class="muted" style="margin:6px 0;">${tok ? `接続中（あと約${left}分。切れたら「接続する」で更新できます）` : '未接続（Google Drive への保存は、接続している間だけ行われます）'}</p>
        <div class="btn-row">
          <button class="btn secondary" id="btn-drive-connect" type="button">${tok ? '接続を更新する' : 'Google Drive に接続する'}</button>
          <button class="btn secondary" id="btn-drive-now" type="button" ${(!tok || (!d.receipts && !d.backup)) ? 'disabled' : ''}>今すぐ Drive に保存</button>
        </div>
        ${driveMessage ? `<p class="muted" id="drive-msg" style="margin-top:8px;">${escapeHtml(driveMessage)}</p>` : ''}
      </div>`;
  }
  function renderCard(){
    const msg = message ? `<p class="muted" id="cloud-msg" style="margin-top:10px;">${escapeHtml(message)}</p>` : '<p class="muted" id="cloud-msg"></p>';
    const head = (tag)=> `<div class="section-title"><h2>アカウント・クラウド同期</h2><span class="muted">${tag}</span></div>`;
    if(!configured()) return `
    <div class="card" id="cloud-card">${head('未設定')}
      <p class="muted">Google アカウントでログインして、旅行データを別の端末や他の人と共有できるようにする機能です。使うには Firebase の設定が必要です（手順は <b>CLOUD_SETUP.md</b> を参照）。設定するまでは、これまでどおりこの端末だけで動作します。</p>
    </div>`;
    if(!ready) return `<div class="card" id="cloud-card">${head('確認中…')}<p class="muted">ログイン状態を確認しています。</p></div>`;
    if(!user) return `
    <div class="card" id="cloud-card">${head('未ログイン')}
      <p class="muted">Google アカウントでログインすると、旅行データが別の端末とも同期され、招待リンクで他の人と旅行を共有できます（パスワードの入力やメールの待ち時間は要りません）。</p>
      <div class="btn-row"><button class="btn accent" id="btn-cloud-google" type="button" ${googleBusy ? 'disabled' : ''}>Google でログイン</button></div>
      ${msg}
    </div>`;
    const last = Number(ls.get(SYNC_KEY) || 0);
    return `
    <div class="card" id="cloud-card">${head('ログイン中')}
      <p>${escapeHtml(user.email || '')} でログインしています。</p>
      <p class="muted">最後の同期：${last ? new Date(last).toLocaleString('ja-JP') : 'まだ同期していません'}　／　保存のたびに自動で同期します。レシート画像は、「ずっと保存」にしたものがクラウドにも保存され、参加者に共有されます。</p>
      <div class="btn-row">
        <button class="btn secondary" id="btn-cloud-sync" ${busy ? 'disabled' : ''}>${busy ? '同期中…' : '今すぐ同期'}</button>
        <button class="btn ghost" id="btn-cloud-logout">ログアウト</button>
      </div>
      ${msg}
      ${driveSection()}
    </div>`;
  }
  function bindCard(){
    const goog = document.getElementById('btn-cloud-google');
    if(goog) goog.onclick = ()=> signInWithGoogle();
    const sync = document.getElementById('btn-cloud-sync');
    if(sync) sync.onclick = ()=> syncNow().then(r=>{ if(r) showToast(`同期しました（送信${r.up}件・受信${r.down}件）`); }).catch(()=>{});
    const out = document.getElementById('btn-cloud-logout');
    if(out) out.onclick = ()=> logout();
    ['receipts', 'backup'].forEach(k=>{
      const el = document.getElementById('drive-' + k);
      if(el) el.onchange = async ()=>{
        try{ await setDriveOption(k, el.checked); }
        catch(e){ el.checked = false; driveMessage = (e && e.code && /^auth\//.test(e.code)) ? explainError(e) : ('Google Drive：' + (e.message || e)); emit(); }
      };
    });
    const conn = document.getElementById('btn-drive-connect');
    if(conn) conn.onclick = async ()=>{
      try{ await driveConnect(); await enqueue(()=> runDriveTasks(true)); emit(); }
      catch(e){ console.error(e); driveMessage = (e && e.code && /^auth\//.test(e.code)) ? explainError(e) : ('Google Drive：' + (e.message || e)); emit(); }
    };
    const now = document.getElementById('btn-drive-now');
    if(now) now.onclick = ()=> enqueue(()=> runDriveTasks(true)).then(()=> emit());
  }

  return {
    start, renderCard, bindCard, configured, explainError, signInWithGoogle, logout,
    syncNow, syncTrip, createInvite, revokeInvite, inviteUrl, joinByToken, removeMember, leaveTrip,
    mergeTrips, driveConnect, setDriveOption,
    onApplied(fn){ appliedListeners.push(fn); },
    onChange(fn){ listeners.push(fn); },
    get user(){ return user; }, get ready(){ return ready; }, get busy(){ return busy; },
    // テスト用: Firebase を使わずに、任意の保存先とユーザーを差し込む
    _useRemote(r, u){ remote = r; user = u; ready = true; emit(); },
    _setFb(x){ fb = x; },
    _resetStart(){ started = false; },
    _onRemoteChange: onRemoteChange, _syncChanged: ()=> enqueue(()=> syncChanged()), _driveGet: driveGet, _runDrive: runDriveTasks
  };
})();
