import Box from '@mui/material/Box';
import CircularProgress from '@mui/material/CircularProgress';
import { useCallback, useEffect, useState } from 'react';
import { api } from './api/client';
import type { NavSection } from './components/AppShell';
import { AdminQuota, type AdminTabKey } from './pages/AdminQuota';
import { Drive } from './pages/Drive';
import { Login } from './pages/Login';
import { ShareView } from './pages/ShareView';
import { AppThemeProvider } from './theme/ThemeContext';

type RouteState =
  | { kind: 'share'; token: string }
  | { kind: 'admin'; tab: AdminTabKey }
  | { kind: 'drive' };

function parseLocation(): RouteState {
  const path = window.location.pathname;
  const shareMatch = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(path);
  if (shareMatch) {
    return { kind: 'share', token: shareMatch[1]! };
  }
  if (path === '/shares' || path.startsWith('/shares/')) {
    return { kind: 'admin', tab: 'shares' };
  }
  if (path === '/admin/storages' || path.startsWith('/admin/storages/')) {
    return { kind: 'admin', tab: 'drivers' };
  }
  if (path === '/admin' || path.startsWith('/admin/')) {
    const params = new URLSearchParams(window.location.search);
    const t = params.get('tab');
    const valid: AdminTabKey[] = ['overview', 'appearance', 'drivers', 'storage', 'endpoints', 'shares', 'security', 'audit', 'ops'];
    const tab = valid.includes(t as AdminTabKey) ? (t as AdminTabKey) : 'overview';
    return { kind: 'admin', tab };
  }
  return { kind: 'drive' };
}

function AppContent() {
  const [route, setRoute] = useState<RouteState>(() => parseLocation());
  const [authState, setAuthState] = useState<'checking' | 'authed' | 'guest'>('checking');

  const navigate = useCallback((path: string) => {
    window.history.pushState({}, '', path);
    setRoute(parseLocation());
  }, []);

  const handleNavSection = useCallback(
    (section: NavSection) => {
      if (section === 'files') navigate('/');
      else if (section === 'shares') navigate('/shares');
      else navigate('/admin');
    },
    [navigate]
  );

  useEffect(() => {
    const onPop = () => setRoute(parseLocation());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  useEffect(() => {
    if (route.kind === 'share') return;
    let alive = true;
    api.auth
      .me()
      .then((res) => {
        if (alive) setAuthState(res.authenticated ? 'authed' : 'guest');
      })
      .catch(() => {
        if (alive) setAuthState('guest');
      });
    return () => {
      alive = false;
    };
  }, [route.kind]);

  useEffect(() => {
    // Already signed in but landed on /login: go straight to the drive (or ?next=).
    if (authState !== 'authed' || route.kind === 'share') return;
    if (window.location.pathname.replace(/\/+$/, '') !== '/login') return;
    const next = new URLSearchParams(window.location.search).get('next');
    const target =
      next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
    window.history.replaceState({}, '', target);
    setRoute(parseLocation());
  }, [authState, route.kind]);

  if (route.kind === 'share') {
    return <ShareView token={route.token} />;
  }

  if (authState === 'checking') {
    return (
      <Box
        sx={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          bgcolor: 'background.default',
        }}
      >
        <CircularProgress size={34} />
      </Box>
    );
  }

  if (authState === 'guest') {
    return (
      <Login
        onSuccess={() => {
          // Visiting /login directly keeps that path in the address bar; after a successful
          // login move to the requested page (?next=/...) or the drive root.
          if (window.location.pathname.replace(/\/+$/, '') === '/login') {
            const next = new URLSearchParams(window.location.search).get('next');
            const target =
              next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') ? next : '/';
            window.history.replaceState({}, '', target);
            setRoute(parseLocation());
          }
          setAuthState('authed');
        }}
      />
    );
  }

  if (route.kind === 'admin') {
    return (
      <AdminQuota
        initialTab={route.tab}
        onNavigate={handleNavSection}
        onLoggedOut={() => {
          setAuthState('guest');
          navigate('/');
        }}
      />
    );
  }

  return (
    <Drive
      onNavigate={handleNavSection}
      onLoggedOut={() => setAuthState('guest')}
    />
  );
}

export function App() {
  return (
    <AppThemeProvider>
      <AppContent />
    </AppThemeProvider>
  );
}
