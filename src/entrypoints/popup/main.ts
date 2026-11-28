import { mount } from 'svelte';
import App from './App.svelte';
import './app.css';

if (
  typeof window !== 'undefined' &&
  (window.location.protocol === 'chrome-extension:' ||
    window.location.protocol === 'moz-extension:')
) {
  document.documentElement.classList.add('is-popup');
}

const app = mount(App, {
  target: document.getElementById('app')!,
});

export default app;
