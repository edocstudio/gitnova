import React from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './theme';
import './styles.css';
import './theme-colors.css';
import {initializeLocale} from './i18n';

void initializeLocale().catch(()=>{/* Keep English available if the catalog is missing. */}).then(()=>{
  createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>);
});
