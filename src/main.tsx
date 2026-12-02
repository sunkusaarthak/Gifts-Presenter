import React from 'react';
import ReactDOM from 'react-dom/client';
import { OutputWindow } from './components/OutputWindow';
import './index.css';

const params = new URLSearchParams(window.location.search);
const isOutputWindow = params.get('window') === 'output';
const App = React.lazy(() => import('./App'));

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    {isOutputWindow ? <OutputWindow /> : <React.Suspense fallback={null}><App /></React.Suspense>}
  </React.StrictMode>,
);

