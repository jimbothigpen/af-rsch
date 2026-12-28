import Link from 'next/link';
import { Settings } from 'lucide-react';

const SettingsButton = () => (
<Link
href="/settings"
aria-label="Settings"
className="p-2.5 rounded-full bg-light-200 text-af-dark-primary/70 dark:bg-dark-200 dark:text-af-light-primary/70 hover:opacity-70 hover:scale-105 transition duration-200 cursor-pointer active:scale-95"
>
<Settings size={19} className="cursor-pointer" />
</Link>
);

export default SettingsButton;
