import { useRef, useState } from 'react';
import { api } from './api.js';

const empty = { name: '', email: '', phone: '', message: '', team: 'sales' };

export default function EnquiryForm() {
  const [form, setForm] = useState(empty);
  const [submissionId, setSubmissionId] = useState(() => crypto.randomUUID());
  const [submitting, setSubmitting] = useState(false);
  const [status, setStatus] = useState('');
  const inFlight = useRef(false);

  const update = (field) => (e) => setForm({ ...form, [field]: e.target.value });

  async function submit(e) {
    e.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setStatus('Sending...');
    try {
      await api('/leads', { method: 'POST', body: { ...form, submission_id: submissionId } });
      setStatus('Thanks! We will be in touch.');
      setForm(empty);
      setSubmissionId(crypto.randomUUID());
    } catch (err) {
      setStatus(err.message);
    } finally {
      inFlight.current = false;
      setSubmitting(false);
    }
  }

  return (
    <section>
      <h1>Contact us</h1>
      <p className="muted">This is the form embedded on client websites.</p>
      <form className="enquiry" onSubmit={submit}>
        <input placeholder="Name" value={form.name} onChange={update('name')} />
        <input placeholder="Email" value={form.email} onChange={update('email')} />
        <input placeholder="Phone (optional)" value={form.phone} onChange={update('phone')} />
        <select value={form.team} onChange={update('team')}>
          <option value="sales">New project</option>
          <option value="accounts">Billing question</option>
        </select>
        <textarea placeholder="How can we help?" value={form.message} onChange={update('message')} />
        <button type="submit" disabled={submitting}>
          {submitting ? 'Sending...' : 'Send'}
        </button>
      </form>
      {status && <p>{status}</p>}
    </section>
  );
}
