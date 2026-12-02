import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { loadAppTimeZone } from './lib/timezone';
import './index.css';

// Show every time in Cerebro's time zone from the first paint (see lib/timezone.ts).
void loadAppTimeZone().finally(() => {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  );
});
