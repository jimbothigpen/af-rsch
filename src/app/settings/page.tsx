import RschSettings from '@/components/Settings/RschSettings';
import PageGate from '@/components/Auth/PageGate';

export default function Page() {
  return (
    <PageGate>
      <RschSettings />
    </PageGate>
  );
}
