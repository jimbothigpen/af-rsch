import { UIConfigField } from '@/lib/config/types';
import { SectionFields } from './Preferences';

const Personalization = (props: {
  fields: UIConfigField[];
  values: Record<string, unknown>;
}) => <SectionFields {...props} dataAdd="personalization" />;

export default Personalization;
