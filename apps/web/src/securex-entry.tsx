/**
 * A standalone entry for the SecureX settlement screen.
 *
 * The rest of this app is behind a `deal-engine` session, and `deal-engine`
 * needs a database. This screen needs neither -- it talks to the chain -- so
 * it gets its own HTML entry and can be served and looked at while the
 * backend is not running.
 *
 * It is the SAME component the app renders, not a copy. When the screen is
 * wired into the authenticated shell, this entry keeps working and there is
 * nothing to keep in step.
 */
import './node-globals';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import SecurexSettlement from './SecurexSettlement';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div className="min-h-screen p-5 md:p-8">
      <div style={{ maxWidth: 1100, margin: '0 auto' }}>
        <SecurexSettlement />
      </div>
    </div>
  </StrictMode>,
);
