import Link from 'next/link';
import { Settings } from 'lucide-react';

const SettingsButtonMobile = () => (
<Link href="/settings" aria-label="Settings" className="lg:hidden">
<Settings size={18} />
</Link>
);

export default SettingsButtonMobile;
