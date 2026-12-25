import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

const CITIES = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];
const DIETS = ['veg', 'eggetarian', 'jain', 'nonveg'];
const ALLERGENS = ['peanut', 'dairy', 'gluten', 'soy', 'egg', 'tree_nut', 'shellfish'];
const SUGGESTIONS = [
  'Order something spicy under ₹300 that arrives in 30 minutes, no peanuts, I am vegetarian',
  'Get me a light jain lunch',
  'Chicken biryani for two',
  'A dessert under ₹150 with no tree nuts',
  'Order 10 paneer biryanis for the office',
  'Kuch spicy mangao, bina dairy, 30 min mein',
  'Your usual?',
  'Track my order',
];

const inr = (n) => `₹${Math.round(n || 0)}`;

const API_BASE = (import.meta.env.VITE_API_BASE || '').replace(/\/$/, '');

async function api(path, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
  return data;
}

function ToolTrace({ calls, openDefault = false }) {
  const [open, setOpen] = useState(openDefault);
  if (!calls?.length) return null;
  return (
    <div className="trace">
      <button className="trace-toggle" onClick={() => setOpen(!open)}>
        <span className="trace-dot" />
        {calls.length} MCP tool {calls.length === 1 ? 'call' : 'calls'}
        <span className="trace-names"> {calls.slice(0, 3).map((c) => c.name).join(' · ')}{calls.length > 3 ? ' …' : ''}</span>
        <span className="chevron">{open ? '▾' : '▸'}</span>
      </button>
      {open && (
        <div className="trace-list">
          {calls.map((c, i) => (
            <div key={c.callId || i} className={`trace-row ${c.isError ? 'trace-err' : ''}`}>
              <div className="trace-row-head">
                <span className="tool-name">{c.name}</span>
                {c.ms != null && <span className="tool-ms">{c.ms}ms</span>}
                {c.isError && <span className="err-badge">blocked by guardrail</span>}
              </div>
              {Object.keys(c.arguments || {}).length > 0 && <code className="trace-args">{JSON.stringify(c.arguments)}</code>}
              {c.resultPreview && <div className="trace-result">{c.resultPreview}</div>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AuthScreen({ onReady }) {
  const [mode, setMode] = useState('eval');
  const [profile, setProfile] = useState({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const [form, setForm] = useState({ email: '', password: '', name: '' });
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const toggleAllergen = (a) => setProfile((p) => ({
    ...p,
    allergens: p.allergens.includes(a) ? p.allergens.filter((x) => x !== a) : [...p.allergens, a],
  }));

  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      const res = mode === 'eval'
        ? await api('/api/eval/token', { method: 'POST', body: profile })
        : await api(`/api/auth/${mode === 'signup' ? 'signup' : 'login'}`, { method: 'POST', body: form });
      onReady(res.token, res.profile);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card">
        <div className="brand"><span className="brand-mark">✦</span> Twiggy <em>Genie</em></div>
        <p className="auth-sub">Order from any MCP-capable assistant, or chat with Genie right here. Your diet, allergens and budget are enforced in code.</p>
        <div className="tabs">
          {['eval', 'signup', 'login'].map((m) => (
            <button key={m} className={mode === m ? 'tab active' : 'tab'} onClick={() => { setMode(m); setError(''); }}>
              {m === 'eval' ? 'Quick test profile' : m === 'signup' ? 'Sign up' : 'Log in'}
            </button>
          ))}
        </div>
        <form onSubmit={submit}>
          {mode === 'eval' ? (
            <>
              <label>City
                <select value={profile.city} onChange={(e) => setProfile({ ...profile, city: e.target.value })}>
                  {CITIES.map((c) => <option key={c}>{c}</option>)}
                </select>
              </label>
              <label>Diet
                <select value={profile.diet} onChange={(e) => setProfile({ ...profile, diet: e.target.value })}>
                  {DIETS.map((d) => <option key={d}>{d}</option>)}
                </select>
              </label>
              <label>Default budget (₹)
                <input type="number" min="50" max="5000" value={profile.budget} onChange={(e) => setProfile({ ...profile, budget: Number(e.target.value) })} />
              </label>
              <div className="field-label">Allergens (avoid)</div>
              <div className="chip-row">
                {ALLERGENS.map((a) => (
                  <button type="button" key={a} className={`chip ${profile.allergens.includes(a) ? 'chip-on' : ''}`} onClick={() => toggleAllergen(a)}>
                    {a.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <>
              {mode === 'signup' && <label>Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Asha" required /></label>}
              <label>Email<input type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} placeholder="you@example.com" required /></label>
              <label>Password<input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} minLength="6" required /></label>
              {mode === 'signup' && (
                <>
                  <label>City<select value={form.city || 'Bengaluru'} onChange={(e) => setForm({ ...form, city: e.target.value })}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
                  <label>Diet<select value={form.diet || 'veg'} onChange={(e) => setForm({ ...form, diet: e.target.value })}>{DIETS.map((d) => <option key={d}>{d}</option>)}</select></label>
                </>
              )}
            </>
          )}
          {error && <div className="error-box">{error}</div>}
          <button className="primary-btn" disabled={busy}>{busy ? 'Setting up…' : mode === 'eval' ? 'Start chatting with Genie →' : mode === 'signup' ? 'Create account' : 'Log in'}</button>
        </form>
      </div>
    </div>
  );
}

function GroupView({ token, code }) {
  const [group, setGroup] = useState(null);
  const [dishId, setDishId] = useState('D0001');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const load = useCallback(() => api(`/api/groups/${code}`, { token }).then(setGroup).catch((e) => setMsg(e.message)), [token, code]);

  useEffect(() => { load(); }, [load]);

  async function suggest(e) {
    e.preventDefault();
    try {
      await api(`/api/groups/${code}/suggestions`, { method: 'POST', token, body: { dish_id: dishId, note } });
      setNote(''); setMsg('Suggestion added!'); load();
    } catch (err) { setMsg(err.message); }
  }
  async function importSuggestions() {
    try {
      const r = await api(`/api/groups/${code}/import`, { method: 'POST', token });
      setMsg(`Imported ${r.added.length} item(s); ${r.skipped.length} blocked by your profile guardrails.`);
    } catch (err) { setMsg(err.message); }
  }

  return (
    <div className="auth-wrap">
      <div className="auth-card group-card">
        <div className="brand"><span className="brand-mark">✦</span> Twiggy <em>Group order</em></div>
        {!group ? <p>{msg || 'Loading group…'}</p> : (
          <>
            <h2>{group.title}</h2>
            <p className="muted">Hosted by {group.host_name} · Share this link with friends. Every item is checked against the host’s diet and allergens before it enters their cart.</p>
            <form onSubmit={suggest}>
              <label>Suggest a dish id (e.g. D0001)
                <input value={dishId} onChange={(e) => setDishId(e.target.value.toUpperCase())} />
              </label>
              <label>Note<input value={note} onChange={(e) => setNote(e.target.value)} placeholder="This one is great!" /></label>
              <button className="primary-btn">Add suggestion</button>
            </form>
            <h3>Friend suggestions ({group.suggestions.length})</h3>
            <ul className="group-list">
              {group.suggestions.map((s, i) => (
                <li key={i}><strong>{s.name}</strong> ×{s.quantity} · {inr(s.price)} <span className="muted">from {s.from}</span>{s.note ? ` — “${s.note}”` : ''}</li>
              ))}
            </ul>
            {group.is_host && <button className="secondary-btn" onClick={importSuggestions}>Import safe suggestions into my cart</button>}
            {msg && <div className="info-box">{msg}</div>}
          </>
        )}
      </div>
    </div>
  );
}

export default function App() {
  const groupCode = useMemo(() => /^\/group\/([A-Z0-9]+)/i.exec(window.location.pathname)?.[1], []);
  const [token, setToken] = useState(() => localStorage.getItem('twiggy_token'));
  const [profile, setProfile] = useState(null);
  const [editingProfile, setEditingProfile] = useState(false);
  const [draft, setDraft] = useState({});
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [cart, setCart] = useState({ items: [], total: 0, subtotal: 0, delivery_fee: 0, eta_minutes: 0 });
  const [liveOrder, setLiveOrder] = useState(null);
  const [memory, setMemory] = useState(null);
  const [voiceOut, setVoiceOut] = useState(false);
  const [listening, setListening] = useState(false);
  const [group, setGroup] = useState(null);
  const [statusMsg, setStatusMsg] = useState('');
  const sessionId = useRef(`web-${Math.random().toString(36).slice(2, 10)}`);
  const chatEnd = useRef(null);
  const inputRef = useRef(null);

  const speak = useCallback((text) => {
    if (!voiceOut || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text.replace(/[₹*#_]/g, '').slice(0, 500));
    u.lang = 'en-IN';
    u.rate = 1.05;
    window.speechSynthesis.speak(u);
  }, [voiceOut]);

  const refresh = useCallback(async (tok) => {
    const t = tok || token;
    if (!t) return;
    try {
      const [me, c, mem] = await Promise.all([
        api('/api/auth/me', { token: t }),
        api('/api/cart', { token: t }),
        api('/api/genie/memory', { token: t }),
      ]);
      setProfile(me.profile);
      setCart(c);
      setMemory(mem);
    } catch (err) {
      if (/401|invalid/i.test(err.message)) {
        localStorage.removeItem('twiggy_token');
        setToken(null);
      }
    }
  }, [token]);

  useEffect(() => { if (token) refresh(token); }, [token, refresh]);
  useEffect(() => { chatEnd.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, busy]);

  // G3: live order status pushed from the order simulator into the chat.
  useEffect(() => {
    if (!token) return;
    const es = new EventSource(`${API_BASE}/api/events?token=${encodeURIComponent(token)}`);
    es.addEventListener('order_update', (ev) => {
      const order = JSON.parse(ev.data);
      setLiveOrder(order);
      setMessages((prev) => [...prev, {
        role: 'system',
        text: `📦 Order ${order.id} → ${order.status.replaceAll('_', ' ')} · ETA ~${order.eta_minutes} min`,
        calls: [],
      }]);
    });
    return () => es.close();
  }, [token]);

  function onReady(newToken, newProfile) {
    localStorage.setItem('twiggy_token', newToken);
    setToken(newToken);
    if (newProfile) setProfile(newProfile);
    setMessages([]);
    setLiveOrder(null);
  }

  function logout() {
    localStorage.removeItem('twiggy_token');
    setToken(null); setProfile(null); setMessages([]); setCart({ items: [] }); setLiveOrder(null);
  }

  async function saveProfile(e) {
    e.preventDefault();
    try {
      const r = await api('/api/profile', { method: 'PATCH', token, body: draft });
      setProfile(r.profile); setEditingProfile(false);
    } catch (err) { setStatusMsg(err.message); }
  }

  async function send(textOverride) {
    const text = (textOverride ?? input).trim();
    if (!text || busy || !token) return;
    setInput(''); setBusy(true); setStatusMsg('');
    const msgIndex = messages.length;
    setMessages((prev) => [...prev, { role: 'user', text }, { role: 'assistant', text: '', calls: [], streaming: true }]);

    try {
      const res = await fetch(`${API_BASE}/api/genie/chat`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, session_id: sessionId.current }),
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalReply = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          const event = block.split('\n').find((l) => l.startsWith('event: '))?.slice(7)?.trim();
          const dataLine = block.split('\n').find((l) => l.startsWith('data: '));
          if (!event || !dataLine) continue;
          let data;
          try { data = JSON.parse(dataLine.slice(6)); } catch { continue; }
          if (event === 'token') {
            finalReply += data.text || '';
            setMessages((prev) => prev.map((m, i) => i === msgIndex + 1 ? { ...m, text: m.text + (data.text || '') } : m));
          } else if (event === 'tool_call') {
            setMessages((prev) => prev.map((m, i) => i === msgIndex + 1 ? { ...m, calls: [...m.calls, { callId: data.callId, name: data.name, arguments: data.arguments }] } : m));
          } else if (event === 'tool_result') {
            const preview = data.result?.message || data.result?.error || (data.result?.count != null ? `${data.result.count} results` : data.result?.status || '');
            setMessages((prev) => prev.map((m, i) => i === msgIndex + 1 ? {
              ...m,
              calls: m.calls.map((c) => c.callId === data.callId ? { ...c, ms: data.ms, isError: data.result?.isError, resultPreview: preview } : c),
            } : m));
          } else if (event === 'cart') {
            setCart(data);
          } else if (event === 'error') {
            setStatusMsg(`Agent error: ${data.message}`);
          }
        }
      }
      setMessages((prev) => prev.map((m, i) => i === msgIndex + 1 ? { ...m, streaming: false } : m));
      speak(finalReply);
      await refresh(token);
    } catch (err) {
      setStatusMsg(err.message);
      setMessages((prev) => prev.map((m, i) => i === msgIndex + 1 ? { ...m, streaming: false, text: m.text || `Error: ${err.message}` } : m));
    } finally {
      setBusy(false);
      inputRef.current?.focus();
    }
  }

  function startVoice() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { setStatusMsg('Voice input needs Chrome or Edge.'); return; }
    const rec = new SR();
    rec.lang = 'en-IN';
    rec.interimResults = false;
    rec.onstart = () => setListening(true);
    rec.onend = () => setListening(false);
    rec.onerror = (e) => { setListening(false); setStatusMsg(`Voice: ${e.error}`); };
    rec.onresult = (e) => {
      const transcript = e.results[0][0].transcript;
      setInput(transcript);
      send(transcript);
    };
    rec.start();
  }

  async function createGroup() {
    try {
      const g = await api('/api/groups', { method: 'POST', token, body: { title: `Genie order from ${profile?.city || 'Twiggy'}` } });
      setGroup(g);
      setStatusMsg(`Share link ready: ${window.location.origin}${g.url}`);
    } catch (err) { setStatusMsg(err.message); }
  }

  if (groupCode && !token) return <AuthScreen onReady={onReady} />;
  if (groupCode) return <GroupView token={token} code={groupCode} />;
  if (!token) return <AuthScreen onReady={onReady} />;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><span className="brand-mark">✦</span> Twiggy <em>Genie</em></div>
        <div className="badges">
          {profile && <>
            <span className="badge">{profile.city}</span>
            <span className={`badge ${profile.diet === 'veg' || profile.diet === 'jain' ? 'veg' : ''}`}>{profile.diet}</span>
            {profile.allergens?.map((a) => <span key={a} className="badge warn">no {a.replace('_', ' ')}</span>)}
            <span className="badge">budget {inr(profile.default_budget)}</span>
          </>}
        </div>
        <div className="actions">
          <button className={`icon-btn ${voiceOut ? 'on' : ''}`} title="Voice replies" onClick={() => setVoiceOut(!voiceOut)}>🔊 {voiceOut ? 'on' : 'off'}</button>
          <button className="icon-btn" onClick={() => { setDraft({ ...profile }); setEditingProfile(true); }}>⚙ Profile</button>
          <button className="icon-btn" onClick={createGroup}>👥 Group</button>
          <button className="icon-btn" onClick={logout}>Log out</button>
        </div>
      </header>

      {statusMsg && <div className="banner" onClick={() => setStatusMsg('')}>{statusMsg}</div>}
      {liveOrder && !['DELIVERED', 'CANCELLED'].includes(liveOrder.status) && (
        <div className="order-strip">
          <span className="pulse" /> Live order <strong>{liveOrder.id}</strong> · {liveOrder.restaurant_name} → <strong>{liveOrder.status.replaceAll('_', ' ')}</strong> · ETA ~{liveOrder.eta_minutes} min
        </div>
      )}

      <div className="layout">
        <aside className="sidebar">
          <div className="panel-title">Try saying</div>
          <div className="suggestions">
            {SUGGESTIONS.map((s) => <button key={s} className="suggest-btn" onClick={() => send(s)} disabled={busy}>{s}</button>)}
          </div>
          {memory?.order_count > 0 && (
            <div className="memory">
              <div className="panel-title">Preference memory</div>
              <div className="muted">{memory.order_count} past order(s)</div>
              {memory.top_dishes.slice(0, 3).map((d) => <div key={d.name} className="memory-row">{d.name} <span>×{d.count}</span></div>)}
            </div>
          )}
          {group && <div className="info-box">Group link: <a href={group.url}>{window.location.origin}{group.url}</a></div>}
          <div className="mcp-note">
            <strong>Same tools as Claude / Cursor</strong>
            <p>Genie calls the Twiggy MCP server over Streamable HTTP at <code>/mcp</code>. Every tool call is visible in the trace.</p>
            <code>POST /api/eval/token</code> → bearer token for MCP clients.
          </div>
        </aside>

        <main className="chat">
          {messages.length === 0 && (
            <div className="welcome">
              <div className="welcome-icon">✦</div>
              <h1>What are you craving?</h1>
              <p>Tell Genie what you want. It respects your diet, allergens and budget, shows a cart preview, and waits for your “yes” before ordering.</p>
            </div>
          )}
          {messages.map((m, i) => (
            <div key={i} className={`msg ${m.role}`}>
              {m.role === 'user' ? <div className="bubble user">{m.text}</div> : (
                <div className="assistant-block">
                  <ToolTrace calls={m.calls} />
                  {m.text && <div className="bubble assistant">{m.text}{m.streaming && <span className="cursor">▍</span>}</div>}
                </div>
              )}
            </div>
          ))}
          <div ref={chatEnd} />
        </main>

        <aside className="cart-panel">
          <div className="panel-title">Live cart <span className="cart-count">{cart.items?.length || 0}</span></div>
          {!cart.restaurant ? (
            <div className="empty-cart">Your cart is empty.<br /><span className="muted">Ask Genie to add something.</span></div>
          ) : (
            <>
              <div className="cart-rest">{cart.restaurant.name}<span className="muted"> · {cart.restaurant.cuisine}</span></div>
              <div className="cart-eta">⏱ ETA ~{cart.eta_minutes} min · {cart.restaurant.city}</div>
              <ul className="cart-items">
                {(cart.items || []).map((item) => (
                  <li key={item.id}>
                    <div className="item-top">
                      <span className={`veg-dot ${item.veg_type === 'veg' ? 'v' : item.veg_type === 'egg' ? 'e' : 'n'}`} />
                      <span className="item-name">{item.name}</span>
                    </div>
                    <div className="item-meta">
                      <button onClick={() => send(`make ${item.name} ${item.quantity + 1}`)} title="Increase">+</button>
                      <span>×{item.quantity}</span>
                      <button onClick={() => send(`remove ${item.name}`)} title="Remove">−</button>
                      <span className="item-price">{inr(item.line_total)}</span>
                    </div>
                    <div className="item-tags">spice {item.spice_level}/5{item.allergens?.length ? ` · ${item.allergens.join(', ')}` : ''}</div>
                  </li>
                ))}
              </ul>
              <div className="cart-totals">
                <div><span>Subtotal</span><span>{inr(cart.subtotal)}</span></div>
                <div><span>Delivery</span><span>{inr(cart.delivery_fee)}</span></div>
                <div className="grand"><span>Total</span><span>{inr(cart.total)}</span></div>
              </div>
              {cart.requires_reconfirmation && <div className="warn-box">Above ₹2,000 safety limit — Genie will ask you to reconfirm.</div>}
              <button className="primary-btn" disabled={busy || !cart.items?.length} onClick={() => send('yes')}>Say yes to place order</button>
              <button className="text-btn" onClick={() => send('clear the cart')}>Clear cart</button>
            </>
          )}
        </aside>
      </div>

      <form className="composer" onSubmit={(e) => { e.preventDefault(); send(); }}>
        <button type="button" className={`mic-btn ${listening ? 'listening' : ''}`} onClick={startVoice} title="Voice order (English / Hinglish)">🎙</button>
        <input ref={inputRef} value={input} onChange={(e) => setInput(e.target.value)} placeholder="Order something spicy under ₹300, no peanuts… (or type Hinglish)" disabled={busy} />
        <button className="send-btn" disabled={busy || !input.trim()}>{busy ? '…' : 'Send'}</button>
      </form>

      {editingProfile && (
        <div className="modal-backdrop" onClick={() => setEditingProfile(false)}>
          <form className="modal" onClick={(e) => e.stopPropagation()} onSubmit={saveProfile}>
            <h2>Your profile</h2>
            <label>Address<input value={draft.address || ''} onChange={(e) => setDraft({ ...draft, address: e.target.value })} /></label>
            <label>City<select value={draft.city || 'Bengaluru'} onChange={(e) => setDraft({ ...draft, city: e.target.value })}>{CITIES.map((c) => <option key={c}>{c}</option>)}</select></label>
            <label>Diet<select value={draft.diet || 'veg'} onChange={(e) => setDraft({ ...draft, diet: e.target.value })}>{DIETS.map((d) => <option key={d}>{d}</option>)}</select></label>
            <label>Default budget (₹)<input type="number" value={draft.default_budget || 500} onChange={(e) => setDraft({ ...draft, default_budget: Number(e.target.value) })} /></label>
            <div className="field-label">Allergens</div>
            <div className="chip-row">
              {ALLERGENS.map((a) => (
                <button type="button" key={a} className={`chip ${(draft.allergens || []).includes(a) ? 'chip-on' : ''}`}
                  onClick={() => setDraft((d) => ({ ...d, allergens: (d.allergens || []).includes(a) ? d.allergens.filter((x) => x !== a) : [...(d.allergens || []), a] }))}>
                  {a.replace('_', ' ')}
                </button>
              ))}
            </div>
            <div className="modal-actions"><button type="button" className="secondary-btn" onClick={() => setEditingProfile(false)}>Cancel</button><button className="primary-btn">Save</button></div>
          </form>
        </div>
      )}
    </div>
  );
}
