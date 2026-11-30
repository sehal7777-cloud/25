'use strict';
const crypto = require('crypto');
const { Webhook } = require('svix');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

module.exports = function registerMarketing(app, db, admin, rateLimit) {
  const now = () => new Date().toISOString();
  const hash = s => crypto.createHash('sha256').update(s).digest('hex');
  const token = () => crypto.randomBytes(32).toString('hex');
  const esc = s => String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const emailOK = s => /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(s) && s.length <= 254;
  const cleanEmail = s => String(s || '').trim().toLowerCase();
  const publicLimit = rateLimit({windowMs: 10 * 60 * 1000, max: 10, message: 'Zu viele Anfragen. Bitte später erneut versuchen.'});
  let sending = false;
  const pdfDir = path.join(__dirname, 'data', 'marketing-pdfs');
  const pdfUpload = multer({storage:multer.memoryStorage(), limits:{fileSize:5*1024*1024,files:1}}).single('file');
  function config() {
    const apiKey = (process.env.MARKETING_RESEND_API_KEY || '').trim();
    const webhookSecret = (process.env.MARKETING_RESEND_WEBHOOK_SECRET || '').trim();
    const from = (process.env.MARKETING_FROM_EMAIL || '').trim();
    const name = (process.env.MARKETING_FROM_NAME || 'Pizzeria Feuerstein').trim();
    const base = (process.env.MARKETING_PUBLIC_URL || '').trim().replace(/\/$/, '');
    const address = (process.env.MARKETING_IMPRINT || '').trim();
    let baseOK = false;
    try { const u = new URL(base); baseOK = u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash && u.pathname === '/'; } catch (_) {}
    const ready = Boolean(apiKey && webhookSecret.startsWith('whsec_') && emailOK(from) && baseOK && address && !/[\r\n<>]/.test(name));
    return {apiKey,webhookSecret,from,name,base,address,ready};
  }
  async function send(c, to, subject, text, html, attachments = [], options = {}) {
    const tags=[{name:'source',value:'feuerstein_marketing'}];
    if(options.subscriberId) tags.push({name:'subscriber_id',value:String(options.subscriberId)});
    if(options.deliveryId) tags.push({name:'delivery_id',value:String(options.deliveryId)});
    const body={from:`${c.name} <${c.from}>`,to:[to],subject,text,html,tags,attachments:attachments.map(a=>({filename:a.filename,content:fs.readFileSync(a.path).toString('base64')}))};
    const headers={'Authorization':`Bearer ${c.apiKey}`,'Content-Type':'application/json'};
    if(options.idempotencyKey) headers['Idempotency-Key']=options.idempotencyKey;
    const response=await fetch('https://api.resend.com/emails',{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
    const result=await response.json().catch(()=>({}));
    if(!response.ok || !result.id) {const e=new Error('Resend API send failed');e.code=`RESEND_HTTP_${response.status}`;throw e;}
    return result;
  }
  function link(c, action, t) { return `${c.base}/newsletter.html?action=${action}&token=${encodeURIComponent(t)}`; }
  function draftInput(body) {
    const v = Object.fromEntries(['name','subject','headline','body','image_url','pdf_file','button_text','button_url'].map(k => [k,String(body?.[k] || '').trim()]));
    if (!v.name || !v.subject || !v.body || v.name.length>120 || v.subject.length>180 || v.headline.length>180 || v.body.length>12000 || v.button_text.length>60 || /[\r\n]/.test(v.subject)) return null;
    if(v.image_url && !/^\/uploads\/media-[a-zA-Z0-9.-]+$/.test(v.image_url)) return null;
    if(v.pdf_file && (!/^[a-f0-9]{32}\.pdf$/.test(v.pdf_file) || !fs.existsSync(path.join(pdfDir,v.pdf_file)))) return null;
    if(v.button_url) { try {const u=new URL(v.button_url);if(u.protocol!=='https:' || u.username || u.password) return null;} catch(_){return null;} }
    return v;
  }
  async function subscribe(email, source, trackingConsent = false) {
    email=cleanEmail(email);
    if(!emailOK(email)) throw new Error('INVALID_EMAIL');
    const c=config(); if(!c.ready) throw new Error('NOT_CONFIGURED');
    const existing=db.queryOne('SELECT * FROM marketing_subscribers WHERE email=?',[email]);
    if(db.queryOne('SELECT email FROM marketing_suppressions WHERE email=?',[email])) return;
    if(existing?.status==='confirmed') return;
    if(existing?.confirm_sent_at && Date.now()-Date.parse(existing.confirm_sent_at)<120000) return;
    const t=token(), time=now(), expiry=new Date(Date.now()+24*3600000).toISOString();
    if(existing) db.run("UPDATE marketing_subscribers SET status='pending', consent_source=?, consent_version=?, tracking_consent=?, tracking_consent_at=?, consent_at=?, confirm_token_hash=?, confirm_expires_at=?, confirm_sent_at=?, unsubscribed_at='', confirmed_at='' WHERE id=?",[source,source==='registration'?'registration-newsletter-v2':'form-newsletter-v2',trackingConsent?1:0,trackingConsent?time:'',time,hash(t),expiry,time,existing.id]);
    else db.run("INSERT INTO marketing_subscribers(email,status,consent_source,consent_version,tracking_consent,tracking_consent_at,consent_at,confirm_token_hash,confirm_expires_at,confirm_sent_at,created_at) VALUES (?,'pending',?,?,?,?,?,?,?,?,?)",[email,source,source==='registration'?'registration-newsletter-v2':'form-newsletter-v2',trackingConsent?1:0,trackingConsent?time:'',time,hash(t),expiry,time,time]);
    db.persist();
    const sub=db.queryOne('SELECT id FROM marketing_subscribers WHERE email=?',[email]);
    const url=link(c,'confirm',t);
    const off=trackingConsent ? link(c,'tracking-off',new URL(issueUnsubscribe(c,sub.id)).searchParams.get('token')) : '';
    try { await send(c,email,'Bitte bestätige deine Newsletter-Anmeldung',`Bitte bestätige deine Anmeldung innerhalb von 24 Stunden: ${url}\n\nFalls du dich nicht angemeldet hast, ignoriere diese E-Mail.${off?'\n\nErfolgsmessung widerrufen: '+off:''}\n\n${c.address}`,`<p>Bitte bestätige deine Anmeldung zum Newsletter innerhalb von 24 Stunden:</p><p><a href="${esc(url)}">Newsletter-Anmeldung bestätigen</a></p><p>Falls du dich nicht angemeldet hast, ignoriere diese E-Mail.</p>${off?`<p><a href="${esc(off)}">Erfolgsmessung widerrufen</a></p>`:''}<p>${esc(c.address)}</p>`,[],{subscriberId:sub.id}); }
    catch(e) { db.run("UPDATE marketing_subscribers SET confirm_sent_at='' WHERE email=? AND confirm_token_hash=?",[email,hash(t)]);db.persist();throw e; }
  }
  app.post('/api/marketing/subscribe', publicLimit, async (req,res) => {
    const email=cleanEmail(req.body?.email);
    if (!emailOK(email) || req.body?.consent !== true) return res.status(400).json({error:'Bitte gib eine gültige E-Mail-Adresse ein und stimme dem Newsletter zu.'});
    try { await subscribe(email,'website',req.body?.tracking_consent===true); res.json({ok:true,message:'Wenn eine Anmeldung möglich ist, erhältst du eine E-Mail mit einem Bestätigungslink. Bitte prüfe auch deinen Spam-Ordner.'}); }
    catch(e) { console.error('Marketing DOI API error:',e.code || e.message);res.status(503).json({error:'Die Bestätigungs-E-Mail konnte nicht versendet werden. Bitte später erneut versuchen.'}); }
  });
  app.post('/api/marketing/confirm',publicLimit,(req,res) => {
    const t=String(req.body?.token || ''); if (!/^[a-f0-9]{64}$/.test(t)) return res.status(400).json({error:'Ungültiger oder abgelaufener Link.'});
    const row=db.queryOne("SELECT id,email,confirm_expires_at FROM marketing_subscribers WHERE confirm_token_hash=? AND status='pending'",[hash(t)]);
    if (!row || !row.confirm_expires_at || Date.parse(row.confirm_expires_at)<Date.now()) return res.status(400).json({error:'Ungültiger oder abgelaufener Link. Bitte melde dich erneut an.'});
    db.run("UPDATE marketing_subscribers SET status='confirmed', confirmed_at=?, confirm_token_hash='', confirm_expires_at='' WHERE id=?",[now(),row.id]); db.persist();
    res.json({ok:true,message:'Deine Anmeldung ist bestätigt. Vielen Dank!'});
    sendWelcome(row).catch(e=>console.error('Welcome email failed:',e.code || e.message));
  });
  app.post('/api/marketing/unsubscribe',publicLimit,(req,res) => {
    const t=String(req.body?.token || ''); if (!/^[a-f0-9]{64}$/.test(t)) return res.status(400).json({error:'Ungültiger Link.'});
    const row=db.queryOne('SELECT subscriber_id FROM marketing_unsubscribe_tokens WHERE token_hash=?',[hash(t)]);
    if (!row) return res.status(400).json({error:'Ungültiger Link.'});
    db.run("UPDATE marketing_subscribers SET status='unsubscribed', tracking_consent=0, unsubscribed_at=?, confirm_token_hash='' WHERE id=?",[now(),row.subscriber_id]); db.persist();
    res.json({ok:true,message:'Du wurdest vom Newsletter abgemeldet.'});
  });
  app.post('/api/marketing/tracking-off',publicLimit,(req,res)=>{
    const t=String(req.body?.token||'');if(!/^[a-f0-9]{64}$/.test(t))return res.status(400).json({error:'Ungültiger Link.'});
    const row=db.queryOne('SELECT subscriber_id FROM marketing_unsubscribe_tokens WHERE token_hash=?',[hash(t)]);
    if(!row)return res.status(400).json({error:'Ungültiger Link.'});
    db.run("UPDATE marketing_subscribers SET tracking_consent=0,tracking_consent_at='' WHERE id=?",[row.subscriber_id]);db.persist();res.json({ok:true,message:'Die Erfolgsmessung wurde deaktiviert. Dein Newsletter bleibt angemeldet.'});
  });
  const pixel=Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64');
  function findTracking(t){if(!/^[a-f0-9]{64}$/.test(t))return null;return db.queryOne(`SELECT x.id,x.opened_at,x.clicked_at,s.status,s.tracking_consent,d.button_url FROM marketing_deliveries x JOIN marketing_subscribers s ON s.id=x.subscriber_id JOIN marketing_drafts d ON d.id=x.draft_id WHERE x.tracking_token_hash=?`,[hash(t)]);}
  app.get('/api/marketing/open/:token',(req,res)=>{
    const row=findTracking(String(req.params.token));
    if(row && row.status==='confirmed' && Number(row.tracking_consent)===1 && !row.opened_at){db.run('UPDATE marketing_deliveries SET opened_at=? WHERE id=?',[now(),row.id]);db.persist();}
    res.set({'Cache-Control':'no-store, private','Content-Type':'image/gif','X-Robots-Tag':'noindex'}).send(pixel);
  });
  app.get('/api/marketing/click/:token',(req,res)=>{
    const row=findTracking(String(req.params.token)); if(!row)return res.status(404).send('Link nicht verfügbar');
    if(row.status==='confirmed' && Number(row.tracking_consent)===1 && !row.clicked_at){db.run('UPDATE marketing_deliveries SET clicked_at=? WHERE id=?',[now(),row.id]);db.persist();}
    const target=row.button_url || config().base;try{const u=new URL(target);if(u.protocol!=='https:')throw new Error();return res.redirect(302,u.toString());}catch(_){return res.status(400).send('Link nicht verfügbar');}
  });
  app.post('/api/marketing/resend-webhook',(req,res)=>{
    const secret=config().webhookSecret, eventId=String(req.headers['svix-id']||'');let event;
    if(!secret || !req.rawBody || !eventId) return res.status(400).json({error:'Ungültiger Webhook.'});
    try{event=new Webhook(secret).verify(req.rawBody.toString('utf8'),req.headers);}catch(_){return res.status(401).json({error:'Ungültige Signatur.'});}
    if(db.queryOne('SELECT event_id FROM marketing_webhook_events WHERE event_id=?',[eventId]))return res.json({ok:true});
    try {
      const data=event.data||{}, tags=data.tags||{}, subscriberId=Number(tags.subscriber_id||0), deliveryId=Number(tags.delivery_id||0);
      const subscriber=subscriberId?db.queryOne('SELECT id,email FROM marketing_subscribers WHERE id=?',[subscriberId]):null;
      const matches=subscriber && Array.isArray(data.to) && data.to.some(e=>cleanEmail(e)===subscriber.email);
      db.atomicPersist(()=>{
      if(tags.source==='feuerstein_marketing' && matches) {
        const delivery=deliveryId?db.queryOne('SELECT id,subscriber_id FROM marketing_deliveries WHERE id=?',[deliveryId]):null;
        if(delivery && delivery.subscriber_id===subscriber.id){
          const cols={'email.delivered':'delivered_at','email.bounced':'bounced_at','email.complained':'complained_at'};
          if(cols[event.type]) db.run(`UPDATE marketing_deliveries SET ${cols[event.type]}=CASE WHEN ${cols[event.type]}='' THEN ? ELSE ${cols[event.type]} END WHERE id=?`,[now(),delivery.id]);
        }
        const permanentlyBounced=event.type==='email.bounced' && String(data.bounce?.type||'').toLowerCase()!=='temporary';
        if(permanentlyBounced || event.type==='email.complained' || event.type==='email.suppressed'){
          const reason=event.type==='email.complained'?'complaint':event.type==='email.suppressed'?'suppressed':'bounce';
          db.run('INSERT OR REPLACE INTO marketing_suppressions(email,reason,created_at) VALUES(?,?,?)',[subscriber.email,reason,now()]);
          db.run("UPDATE marketing_subscribers SET status='suppressed',tracking_consent=0,confirm_token_hash='' WHERE id=?",[subscriber.id]);
        }
      }
      db.run('INSERT INTO marketing_webhook_events(event_id,created_at) VALUES(?,?)',[eventId,now()]);
      });return res.json({ok:true});
    } catch(e){console.error('Resend webhook error:',e.message);return res.status(500).json({error:'Webhook konnte nicht verarbeitet werden.'});}
  });
  app.get('/api/admin/marketing/summary',admin,(_req,res) => {
    const count = status => Number(db.queryOne('SELECT COUNT(*) AS n FROM marketing_subscribers WHERE status=?',[status]).n);
    res.json({drafts:db.queryOne('SELECT COUNT(*) AS n FROM marketing_drafts').n,confirmedSubscribers:count('confirmed'),pendingSubscribers:count('pending'),unsubscribedSubscribers:count('unsubscribed'),smtpReady:config().ready});
  });
  // Paginiert und serverseitig gefiltert: keine stille 5000-Kontakte-Abschneidung.
  app.get('/api/admin/marketing/contacts',admin,(req,res) => {
    const rawPage=Number(req.query.page || 1);
    if(!Number.isSafeInteger(rawPage) || rawPage < 1 || rawPage > 100000) return res.status(400).json({error:'Ungültige Seite.'});
    const rawSearch=typeof req.query.q==='string'?req.query.q.trim():'';
    if(rawSearch.length>120) return res.status(400).json({error:'Suchbegriff ist zu lang.'});
    const search=rawSearch.replace(/[\\%_]/g, '\\$&');
    const where=search ? " WHERE email LIKE ? ESCAPE '\\'" : '';
    const params=search ? ['%'+search+'%'] : [];
    const total=Number(db.queryOne('SELECT COUNT(*) AS n FROM marketing_subscribers'+where,params).n);
    const size=100,page=Math.min(rawPage,Math.max(1,Math.ceil(total/size)));
    const contacts=db.queryAll('SELECT id,email,status,consent_source,consent_version,tracking_consent,tracking_consent_at,consent_at,confirmed_at,unsubscribed_at FROM marketing_subscribers'+where+' ORDER BY id DESC LIMIT ? OFFSET ?',[...params,size,(page-1)*size]);
    res.set('Cache-Control','no-store').json({contacts,page,pageSize:size,total,pages:Math.max(1,Math.ceil(total/size))});
  });
  // Exports all contacts independent of the current page, with spreadsheet-formula escaping.
  app.get('/api/admin/marketing/contacts.csv',admin,async(req,res) => {
    const csv=v=>'"'+String(v??'').replace(/^[\s]*[=+@\-]/,"'$&").replace(/"/g,'""')+'"';
    res.set({'Content-Type':'text/csv; charset=utf-8','Content-Disposition':'attachment; filename="newsletter-kontakte.csv"','Cache-Control':'no-store'});
    res.write('\uFEFF'+['E-Mail','Status','Einwilligung','Bestätigt','Abgemeldet'].map(csv).join(';')+'\r\n');
    let cursor=Number.MAX_SAFE_INTEGER;
    try {
      while(!res.destroyed) {
        const rows=db.queryAll('SELECT id,email,status,consent_at,confirmed_at,unsubscribed_at FROM marketing_subscribers WHERE id < ? ORDER BY id DESC LIMIT 250',[cursor]);
        if(!rows.length)break;
        const text=rows.map(c=>[c.email,c.status,c.consent_at,c.confirmed_at,c.unsubscribed_at].map(csv).join(';')).join('\r\n')+'\r\n';
        cursor=rows[rows.length-1].id;
        if(!res.write(text)) await new Promise(resolve=>{const done=()=>{res.off('drain',done);res.off('close',done);resolve();};res.once('drain',done);res.once('close',done);});
      }
      if(!res.destroyed)res.end();
    } catch(e) {console.error('Contact export error:',e.message);res.destroy();}
  });
  app.get('/api/admin/marketing/drafts',admin,(_req,res) => res.json({drafts:db.queryAll(`SELECT d.*, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.status='accepted') AS accepted_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.status='unknown') AS unknown_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.status='queued') AS queued_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.status='skipped') AS skipped_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.delivered_at<>'') AS delivered_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.opened_at<>'') AS opened_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.clicked_at<>'') AS clicked_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.bounced_at<>'') AS bounced_count, (SELECT COUNT(*) FROM marketing_deliveries x WHERE x.draft_id=d.id AND x.complained_at<>'') AS complained_count FROM marketing_drafts d ORDER BY d.id DESC LIMIT 200`)}));
  app.post('/api/admin/marketing/drafts',admin,(req,res) => {
    const v=draftInput(req.body); if(!v) return res.status(400).json({error:'Bitte gültigen Kampagnennamen, Betreff und Nachricht eingeben.'});
    const id=db.run("INSERT INTO marketing_drafts(name,subject,headline,body,image_url,pdf_file,button_text,button_url,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'draft',?,?)",[v.name,v.subject,v.headline,v.body,v.image_url,v.pdf_file,v.button_text,v.button_url,now(),now()]); db.persist(); res.status(201).json({id});
  });
  app.put('/api/admin/marketing/drafts/:id',admin,(req,res) => {
    const v=draftInput(req.body), row=db.queryOne('SELECT * FROM marketing_drafts WHERE id=?',[Number(req.params.id)]);
    if (!row) return res.status(404).json({error:'Kampagne nicht gefunden.'}); if (row.status!=='draft') return res.status(409).json({error:'Nur Entwürfe können bearbeitet werden.'}); if(!v) return res.status(400).json({error:'Bitte gültigen Namen, Betreff und Nachricht eingeben.'});
    db.run('UPDATE marketing_drafts SET name=?,subject=?,headline=?,body=?,image_url=?,pdf_file=?,button_text=?,button_url=?,updated_at=? WHERE id=?',[v.name,v.subject,v.headline,v.body,v.image_url,v.pdf_file,v.button_text,v.button_url,now(),row.id]); db.persist(); res.json({ok:true});
  });
  app.delete('/api/admin/marketing/drafts/:id',admin,(req,res) => {
    const row=db.queryOne('SELECT * FROM marketing_drafts WHERE id=?',[Number(req.params.id)]); if(!row) return res.status(404).json({error:'Kampagne nicht gefunden.'}); if(row.status!=='draft') return res.status(409).json({error:'Nur Entwürfe können gelöscht werden.'}); db.run('DELETE FROM marketing_drafts WHERE id=?',[row.id]); db.persist(); res.json({ok:true});
  });
  app.get('/api/admin/marketing/config',admin,(_req,res) => { const c=config(); res.json({ready:c.ready,provider:'Resend HTTPS',apiKeyConfigured:!!c.apiKey,webhookConfigured:c.webhookSecret.startsWith('whsec_'),fromConfigured:emailOK(c.from),urlConfigured:(()=>{try { const u=new URL(c.base); return u.protocol==='https:' && !u.username && !u.password && !u.search && !u.hash && u.pathname==='/'; } catch (_) { return false; }})(),imprintConfigured:!!c.address}); });
  app.post('/api/admin/marketing/test',admin,async(req,res)=>{
    const c=config(), to=cleanEmail(req.body?.email); if(!emailOK(to)) return res.status(400).json({error:'Bitte eine gültige Test-E-Mail-Adresse eingeben.'}); if(!c.ready) return res.status(400).json({error:'Resend-Konfiguration ist unvollständig.'});
    try { await send(c,to,'Feuerstein Marketing – Resend-Test',`Der Resend-Test war erfolgreich.\n\n${c.address}`,`<p>Der Resend-Test war erfolgreich.</p><p>${esc(c.address)}</p>`); res.json({ok:true}); } catch(e){console.error('Marketing API test error:',e.code || 'SEND_FAILED');res.status(502).json({error:'Resend-Test fehlgeschlagen. Server-Logs und Zugangsdaten prüfen.'});}
  });
  function issueUnsubscribe(c, subscriberId) {
    const t=token(); db.run('INSERT INTO marketing_unsubscribe_tokens(token_hash,subscriber_id,created_at) VALUES(?,?,?)',[hash(t),subscriberId,now()]); db.persist(); return link(c,'unsubscribe',t);
  }
  async function sendWelcome(row) {
    const opt=db.queryOne("SELECT value FROM marketing_options WHERE key='welcome_enabled'");
    const fresh=db.queryOne('SELECT status,tracking_consent FROM marketing_subscribers WHERE id=?',[row.id]);
    const c=config(); if(opt?.value!=='true' || !c.ready || fresh?.status!=='confirmed') return;
    const unsub=issueUnsubscribe(c,row.id), subject='Willkommen bei Pizzeria Feuerstein!';
    const msg='Vielen Dank für deine Anmeldung! Freue dich auf Neuigkeiten und Angebote von Pizzeria Feuerstein.';
    const off=Number(fresh.tracking_consent)===1?link(c,'tracking-off',new URL(unsub).searchParams.get('token')):'';
    await send(c,row.email,subject,`${msg}\n\n${c.address}\nAbmelden: ${unsub}${off?'\nErfolgsmessung widerrufen: '+off:''}`,`<p>${esc(msg)}</p><p>${esc(c.address)}<br><a href="${esc(unsub)}">Newsletter abmelden</a>${off?` · <a href="${esc(off)}">Erfolgsmessung widerrufen</a>`:''}</p>`,[],{subscriberId:row.id});
  }
  app.get('/api/admin/marketing/automation',admin,(_req,res)=>res.json({welcomeEnabled:db.queryOne("SELECT value FROM marketing_options WHERE key='welcome_enabled'")?.value==='true'}));
  app.put('/api/admin/marketing/automation',admin,(req,res)=>{db.run("INSERT OR REPLACE INTO marketing_options(key,value) VALUES('welcome_enabled',?)",[req.body?.welcomeEnabled===true?'true':'false']);db.persist();res.json({ok:true});});
  app.post('/api/admin/marketing/pdf',admin,(req,res)=>pdfUpload(req,res,err=>{
    if(err) return res.status(400).json({error:'PDF darf höchstens 5 MB groß sein.'});
    if(!req.file || !req.file.buffer.subarray(0,5).equals(Buffer.from('%PDF-'))) return res.status(400).json({error:'Bitte eine gültige PDF-Datei auswählen.'});
    fs.mkdirSync(pdfDir,{recursive:true}); const name=crypto.randomBytes(16).toString('hex')+'.pdf'; fs.writeFileSync(path.join(pdfDir,name),req.file.buffer,{mode:0o600});res.json({file:name});
  }));
  app.get('/api/admin/marketing/analytics',admin,(_req,res)=>{
    const n=(sql)=>Number(db.queryOne(sql).n);
    res.json({campaigns:n("SELECT COUNT(*) n FROM marketing_drafts WHERE status IN ('completed','paused','sending','scheduled')"),accepted:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE status='accepted'"),unknown:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE status='unknown'"),unsubscribed:n("SELECT COUNT(*) n FROM marketing_subscribers WHERE status='unsubscribed'"),delivered:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE delivered_at<>''"),opened:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE opened_at<>''"),clicked:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE clicked_at<>''"),bounced:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE bounced_at<>''"),complained:n("SELECT COUNT(*) n FROM marketing_deliveries WHERE complained_at<>''"),suppressed:n("SELECT COUNT(*) n FROM marketing_suppressions")});
  });
  app.post('/api/admin/marketing/drafts/:id/send',admin,(req,res)=>{
    const c=config(), id=Number(req.params.id), draft=db.queryOne('SELECT * FROM marketing_drafts WHERE id=?',[id]);
    if(!c.ready) return res.status(400).json({error:'Resend und öffentliche URL müssen zuerst eingerichtet sein.'});
    if(!draft || draft.status!=='draft') return res.status(409).json({error:'Nur ein gespeicherter Entwurf kann versendet werden.'});
    if(req.body?.confirm !== true) return res.status(400).json({error:'Versand bitte ausdrücklich bestätigen.'});
    const contacts=db.queryAll("SELECT id FROM marketing_subscribers s WHERE status='confirmed' AND NOT EXISTS (SELECT 1 FROM marketing_suppressions x WHERE x.email=s.email) ORDER BY id LIMIT 501");
    if(!contacts.length) return res.status(400).json({error:'Keine bestätigten Kontakte vorhanden.'});
    if(contacts.length>500) return res.status(400).json({error:'Dieses System unterstützt derzeit höchstens 500 Kontakte pro Kampagne.'});
    const raw=String(req.body?.scheduled_at || ''), timestamp=raw ? Date.parse(raw) : Date.now();
    if(!Number.isFinite(timestamp) || (raw && (timestamp < Date.now()-60000 || timestamp > Date.now()+366*86400000))) return res.status(400).json({error:'Bitte einen gültigen zukünftigen Zeitpunkt innerhalb eines Jahres wählen.'});
    try {
      db.atomicPersist(()=>{
        for(const contact of contacts) db.run("INSERT INTO marketing_deliveries(draft_id,subscriber_id,status,updated_at) VALUES(?,?,'queued',?)",[id,contact.id,now()]);
        db.run("UPDATE marketing_drafts SET status='scheduled',target_count=?,scheduled_at=?,updated_at=? WHERE id=?",[contacts.length,new Date(timestamp).toISOString(),now(),id]);
      });
    } catch(e) { console.error('queue error',e.message);return res.status(500).json({error:'Kampagne konnte nicht geplant werden.'}); }
    res.json({ok:true,count:contacts.length});
    setTimeout(tick,50);
  });
  app.post('/api/admin/marketing/drafts/:id/cancel',admin,(req,res)=>{
    const id=Number(req.params.id),d=db.queryOne('SELECT status FROM marketing_drafts WHERE id=?',[id]);
    if(!d || d.status!=='scheduled') return res.status(409).json({error:'Nur geplante Kampagnen können storniert werden.'});
    db.run("DELETE FROM marketing_deliveries WHERE draft_id=? AND status='queued'",[id]);db.run("UPDATE marketing_drafts SET status='draft',scheduled_at='',target_count=0,updated_at=? WHERE id=?",[now(),id]);db.persist();res.json({ok:true});
  });
  app.post('/api/admin/marketing/drafts/:id/resume',admin,(req,res)=>{
    const id=Number(req.params.id),d=db.queryOne('SELECT status FROM marketing_drafts WHERE id=?',[id]);
    if(!d || d.status!=='paused' || req.body?.confirm!==true) return res.status(409).json({error:'Nur pausierte Sendungen können ausdrücklich fortgesetzt werden.'});
    if(!config().ready) return res.status(400).json({error:'Resend-Konfiguration prüfen.'});
    db.run("UPDATE marketing_drafts SET status='scheduled',scheduled_at=?,updated_at=? WHERE id=?",[now(),now(),id]);db.persist();res.json({ok:true});setTimeout(tick,50);
  });
  function campaignContent(c,d,unsub,trackingToken='') {
    const target=d.button_url||c.base, url=trackingToken?`${c.base}/api/marketing/click/${trackingToken}`:target, label=d.button_text||'Jetzt entdecken';
    const image=d.image_url ? `<img src="${esc(c.base+d.image_url)}" alt="" style="width:100%;height:auto;display:block">`:'';
    const unsubToken=new URL(unsub).searchParams.get('token');
    const off=trackingToken && unsubToken ? link(c,'tracking-off',unsubToken) : '';
    const pixel=trackingToken?`<img src="${esc(c.base+'/api/marketing/open/'+trackingToken)}" alt="" width="1" height="1" style="display:block">`:'';
    const text=`${d.headline}\n\n${d.body}\n\n${label}: ${url}\n\n${c.address}\nNewsletter abmelden: ${unsub}${off?'\nErfolgsmessung widerrufen: '+off:''}`;
    const html=`<div style="font-family:Arial,sans-serif;max-width:600px;margin:auto;color:#242327"><div style="background:#ffffff;padding:18px 26px;border-bottom:3px solid #f97316"><img src="${esc(c.base+'/images/feuerstein-logo.png')}" alt="Pizzeria Feuerstein" width="120" style="display:block;width:120px;height:auto;border:0"></div>${image}<div style="padding:26px"><h1>${esc(d.headline)}</h1><p style="line-height:1.7;white-space:pre-wrap">${esc(d.body)}</p><p><a href="${esc(url)}" style="background:#f97316;color:white;padding:12px 20px;text-decoration:none">${esc(label)}</a></p></div><div style="padding:20px;color:#777;font-size:12px;border-top:1px solid #eee">${esc(c.address)}<br><a href="${esc(unsub)}">Newsletter abmelden</a>${off?` · <a href="${esc(off)}">Erfolgsmessung widerrufen</a>`:''}</div>${pixel}</div>`;
    const attachments=d.pdf_file ? [{filename:'Feuerstein-Angebot.pdf',path:path.join(pdfDir,d.pdf_file),contentType:'application/pdf'}] : [];
    return {text,html,attachments};
  }
  app.post('/api/admin/marketing/drafts/:id/test',admin,async(req,res)=>{
    const c=config(),to=cleanEmail(req.body?.email),d=db.queryOne('SELECT * FROM marketing_drafts WHERE id=?',[Number(req.params.id)]);
    if(!emailOK(to) || !d) return res.status(400).json({error:'Gültige Testadresse und gespeicherten Entwurf angeben.'});
    if(!c.ready) return res.status(400).json({error:'Resend-Konfiguration ist unvollständig.'});
    if(d.pdf_file && !fs.existsSync(path.join(pdfDir,d.pdf_file))) return res.status(400).json({error:'PDF-Datei nicht gefunden.'});
    const content=campaignContent(c,d,c.base+'/newsletter.html');
    try {await send(c,to,'[TEST] '+d.subject,content.text,content.html,content.attachments);res.json({ok:true});}catch(e){console.error('Campaign test error:',e.code||'SEND_FAILED');res.status(502).json({error:'Testversand fehlgeschlagen. Resend-Einstellungen und Server-Logs prüfen.'});}
  });
  async function tick() {
    if(sending) return;
    const d=db.queryOne("SELECT * FROM marketing_drafts WHERE status='scheduled' AND scheduled_at<=? ORDER BY scheduled_at,id LIMIT 1",[now()]);
    if(!d) return;
    sending=true;
    try {
      if(!config().ready || (d.pdf_file && !fs.existsSync(path.join(pdfDir,d.pdf_file)))) { db.run("UPDATE marketing_drafts SET status='paused',updated_at=? WHERE id=?",[now(),d.id]);db.persist();return; }
      db.run("UPDATE marketing_drafts SET status='sending',updated_at=? WHERE id=?",[now(),d.id]);db.persist();
      const entries=db.queryAll("SELECT id,subscriber_id FROM marketing_deliveries WHERE draft_id=? AND status='queued' ORDER BY id",[d.id]);
      for(const entry of entries) {
        const contact=db.queryOne('SELECT id,email,status,tracking_consent FROM marketing_subscribers WHERE id=?',[entry.subscriber_id]);
        if(!contact || contact.status!=='confirmed' || db.queryOne('SELECT email FROM marketing_suppressions WHERE email=?',[contact.email])) {db.run("UPDATE marketing_deliveries SET status='skipped',updated_at=? WHERE id=?",[now(),entry.id]);db.persist();continue;}
        const c=config(), unsub=issueUnsubscribe(c,contact.id), track=Number(contact.tracking_consent)===1?token():'';
        if(track) db.run('UPDATE marketing_deliveries SET tracking_token_hash=? WHERE id=?',[hash(track),entry.id]);
        const content=campaignContent(c,d,unsub,track);
        // Mark uncertain before the API call to avoid duplicate sends following a crash.
        db.run("UPDATE marketing_deliveries SET status='unknown',updated_at=? WHERE id=?",[now(),entry.id]);db.persist();
        try { const result=await send(c,contact.email,d.subject,content.text,content.html,content.attachments,{deliveryId:entry.id,subscriberId:contact.id,idempotencyKey:'marketing-delivery/'+entry.id});db.run("UPDATE marketing_deliveries SET status='accepted',provider_message_id=?,updated_at=? WHERE id=?",[result.id,now(),entry.id]);db.persist(); }
        catch(e) { console.error('Marketing campaign API error:',e.code||'SEND_FAILED');db.run("UPDATE marketing_drafts SET status='paused',updated_at=? WHERE id=?",[now(),d.id]);db.persist();return; }
        await new Promise(r=>setTimeout(r,1000));
      }
      db.run("UPDATE marketing_drafts SET status='completed',updated_at=? WHERE id=?",[now(),d.id]);db.persist();
    } catch(e) {console.error('Marketing queue error:',e.message);try{db.run("UPDATE marketing_drafts SET status='paused',updated_at=? WHERE id=?",[now(),d.id]);db.persist();}catch(_){} }
    finally {sending=false;}
  }
  function start(){
    // A message marked unknown might already have been accepted. Never resend it automatically.
    db.run("UPDATE marketing_drafts SET status='paused' WHERE status='sending'");db.persist();
    const timer=setInterval(()=>tick().catch(e=>console.error('Marketing scheduler:',e.message)),5000);timer.unref();
    tick().catch(e=>console.error('Marketing scheduler:',e.message));
  }
  return {subscribe,start};
};
