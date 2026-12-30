import { useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import {
  ChartNoAxesCombined,
  Wallet,
  ArrowLeftRight,
  PanelsTopLeft,
  Target,
  HandCoins,
  PieChart,
  CreditCard,
  PanelTopClose,
  PanelTopOpen,
  X,
  Settings,
  LogOut,
  User,
  Bell,
  Layers,
} from 'lucide-react';
import type { AppTab } from '../types';

const destinations = [
  { id: 'dashboard', label: 'Overview', icon: PanelsTopLeft },
  { id: 'accounts', label: 'Wallets', icon: Wallet },
  { id: 'inflow_outflow', label: 'Transactions', icon: ArrowLeftRight },
  { id: 'budgets', label: 'Budgets', icon: PieChart },
  { id: 'goals', label: 'Goals', icon: Target },
  { id: 'debts', label: 'Debts', icon: CreditCard },
  { id: 'loans', label: 'Loans', icon: HandCoins },
  { id: 'reports', label: 'Reports', icon: ChartNoAxesCombined },
] as const;

export function Brand() {
  return (
    <span className="wordmark">
      <Layers size={27} strokeWidth={2.4} />
      EM Budget
    </span>
  );
}

interface NavigationProps {
  active: AppTab;
  navigate: (id: AppTab) => void;
}

function Destinations({ active, navigate }: NavigationProps) {
  return (
    <>
      {destinations.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          title={label}
          aria-label={label}
          aria-current={id === active ? 'page' : undefined}
          onClick={() => navigate(id)}
        >
          <Icon size={17} />
          <span>{label}</span>
          {active === id && (
            <motion.i layoutId="page-marker" transition={{ type: 'spring', stiffness: 420, damping: 36 }} />
          )}
        </button>
      ))}
    </>
  );
}

export function Navigation({ compact, toggle, ...routes }: NavigationProps & { compact: boolean; toggle: () => void }) {
  return (
    <nav aria-label="Workspace" className="workspace-nav" data-compact={compact}>
      <Destinations {...routes} />
      <button
        className="compact-toggle"
        aria-label="Compact navigation"
        aria-pressed={compact}
        title={compact ? 'Show labels' : 'Hide labels'}
        onClick={toggle}
      >
        {compact ? <PanelTopOpen size={17} /> : <PanelTopClose size={17} />}
      </button>
    </nav>
  );
}

interface MenuProps extends NavigationProps {
  close: () => void;
  settings: () => void;
  profile: () => void;
  alerts: () => void;
  logout: () => void;
  children: React.ReactNode;
}
export function WorkspaceMenu({ active, navigate, close, settings, profile, alerts, logout, children }: MenuProps) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  function choose(callback: () => void) {
    close();
    callback();
  }
  return (
    <dialog
      ref={ref}
      className="workspace-menu"
      id="mobile-core-nav-drawer"
      aria-label="Workspace menu"
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div>
        <header>
          <Brand />
          <button aria-label="Close menu" onClick={close}>
            <X size={20} />
          </button>
        </header>
        {children}
        <nav>
          <Destinations active={active} navigate={(id) => choose(() => navigate(id))} />
        </nav>
        <div className="menu-tools">
          <button onClick={() => choose(profile)}>
            <User size={17} />
            Profile
          </button>
          <button onClick={() => choose(settings)}>
            <Settings size={17} />
            Settings
          </button>
          <button onClick={() => choose(alerts)}>
            <Bell size={17} />
            Notifications
          </button>
          <button onClick={() => choose(logout)}>
            <LogOut size={17} />
            Sign out
          </button>
        </div>
      </div>
    </dialog>
  );
}
