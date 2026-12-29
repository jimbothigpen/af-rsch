import { UIConfigField } from '@/lib/config/types';
import { SectionFields } from './Preferences';

const Search = (props: {
  fields: UIConfigField[];
  values: Record<string, unknown>;
}) => <SectionFields {...props} dataAdd="search" />;

export default Search;
