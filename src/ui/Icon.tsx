import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Copy,
  Edit,
  FileText,
  FolderOpen,
  History,
  InfoCircle,
  Link,
  Maximize,
  Minimize,
  Minus,
  PinTack,
  Plus,
  Send,
  Settings,
  TriangleWarning,
  User,
  Window,
  X,
  Clock,
} from "reicon-react";

const icons = {
  brand: Link,
  dock: ArrowRight,
  chevron: ChevronDown,
  left: ChevronLeft,
  up: ChevronUp,
  minimize: Minus,
  shrink: Minimize,
  expand: Maximize,
  close: X,
  plus: Plus,
  arrow: ArrowUpRight,
  check: Check,
  copy: Copy,
  history: History,
  info: InfoCircle,
  send: Send,
  edit: Edit,
  folder: FolderOpen,
  file: FileText,
  warning: TriangleWarning,
  settings: Settings,
  pin: PinTack,
  user: User,
  window: Window,
  clock: Clock,
};

export function Icon({ name }: { name: keyof typeof icons }) {
  const Glyph = icons[name];
  return (
    <span className="icon" data-icon={name} aria-hidden="true">
      <Glyph size={18} strokeWidth={1.5} />
    </span>
  );
}

export function BrandIcon() {
  return (
    <img draggable={false} className="brand-image" src="../../assets/app-icon.png" alt="AgentsBridge" />
  );
}
