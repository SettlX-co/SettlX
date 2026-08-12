import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { useToast } from '../toast';
import { useTranslation } from 'react-i18next';
import { MessageCircle, X, Send } from 'lucide-react';
import { Spinner } from './Loading';

type ChatEntry = { role: 'user' | 'assistant'; content: string };

/**
 * Floating help widget, mounted once for the whole app — purely advisory
 * (answers questions, never touches account data or triggers any action
 * itself). Conversation lives in local state only; nothing is persisted
 * server-side for this first version.
 */
export function AssistantChat() {
  const { t } = useTranslation();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [messages, open]);

  const send = async () => {
    const text = input.trim();
    if (!text || busy) return;
    const next: ChatEntry[] = [...messages, { role: 'user', content: text }];
    setMessages(next);
    setInput('');
    setBusy(true);
    try {
      const { reply } = await api.assistantChat(next);
      setMessages((m) => [...m, { role: 'assistant', content: reply }]);
    } catch (e: any) {
      toast.error(e.message || t('assistant.error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed bottom-5 right-5 z-50">
      {open && (
        <div className="mb-3 w-[min(92vw,360px)] h-[min(70vh,480px)] modal-surface flex flex-col overflow-hidden animate-fade-up">
          <div className="flex items-center justify-between px-4 py-3 border-b border-ink-600">
            <span className="text-sm font-serif text-cream inline-flex items-center gap-1.5">
              <MessageCircle size={15} className="text-gold" />{t('assistant.title')}
            </span>
            <button onClick={() => setOpen(false)} className="icon-btn" aria-label={t('common.close')}><X size={16} /></button>
          </div>
          <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 py-3 space-y-3">
            {messages.length === 0 && (
              <p className="text-cream-dim/60 text-sm">{t('assistant.intro')}</p>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`text-sm max-w-[85%] px-3 py-2 rounded-lg ${
                m.role === 'user' ? 'ml-auto bg-gold/10 text-cream' : 'bg-ink-700/50 text-cream'
              }`}>
                {m.content}
              </div>
            ))}
            {busy && <div className="inline-flex items-center gap-2 text-cream-dim/60 text-xs"><Spinner size={12} />{t('assistant.thinking')}</div>}
          </div>
          <form
            onSubmit={(e) => { e.preventDefault(); send(); }}
            className="flex items-center gap-2 px-3 py-3 border-t border-ink-600"
          >
            <input
              className="field flex-1"
              placeholder={t('assistant.placeholder')}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              disabled={busy}
            />
            <button type="submit" disabled={busy || !input.trim()} className="btn-gold !p-2.5" aria-label={t('assistant.send')}>
              <Send size={15} />
            </button>
          </form>
        </div>
      )}
      <button
        onClick={() => setOpen((o) => !o)}
        className="w-14 h-14 rounded-full flex items-center justify-center text-ink-900 transition-all duration-200 active:scale-95"
        style={{ backgroundImage: 'var(--gradient-gold)', boxShadow: 'var(--shadow-gold)' }}
        aria-label={t('assistant.title')}
      >
        {open ? <X size={22} /> : <MessageCircle size={22} />}
      </button>
    </div>
  );
}
