import { useRef, useState } from 'react';
import {
  Button,
  FormField,
  Input,
  Select,
  Switch,
  useTheme,
} from '@agent-fabric/core/ui';
import { toast } from 'sonner';
import { UIConfigField } from '@/lib/config/types';

const textareaCls =
  'w-full rounded-af border border-af-light-300 bg-af-light-primary px-3 py-1.5 text-sm text-af-dark-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent-500 disabled:cursor-not-allowed disabled:opacity-60 dark:border-af-dark-300 dark:bg-af-dark-primary dark:text-af-light-primary';

const SectionField = ({
  field,
  initialValue,
  dataAdd,
  onSaveServer,
}: {
  field: UIConfigField;
  initialValue: any;
  dataAdd: string;
  onSaveServer: (key: string, newValue: any) => Promise<void>;
}) => {
  const [value, setValue] = useState(initialValue);
  const [saving, setSaving] = useState(false);
  const [show, setShow] = useState(false);
  const { setMode: setTheme } = useTheme();

  const save = async (newValue: any) => {
    // The server's mask stands for the stored secret, which must stay.
    if (field.type === 'password' && newValue === '********') return;
    setSaving(true);
    setValue(newValue);
    try {
      if (field.scope === 'client') {
        localStorage.setItem(field.key, String(newValue));
        if (field.key === 'theme') setTheme(newValue);
        window.dispatchEvent(new Event('client-config-changed'));
      } else {
        await onSaveServer(field.key, newValue);
      }
    } catch (error) {
      console.error('Error saving config:', error);
      toast.error('Failed to save configuration.');
    } finally {
      setTimeout(() => setSaving(false), 150);
    }
  };

  const shared = {
    label: field.name,
    hint: field.description,
    disabled: saving,
  };
  const text = {
    value: value ?? field.default ?? '',
    onChange: (event: { target: { value: string } }) =>
      setValue(event.target.value),
    onBlur: (event: { target: { value: string } }) => save(event.target.value),
  };

  switch (field.type) {
    case 'select':
      return (
        <Select
          {...shared}
          value={value}
          onChange={(event) => save(event.target.value)}
          options={field.options.map((option) => ({
            value: option.value,
            label: option.name,
          }))}
        />
      );
    case 'switch':
      return (
        <Switch
          {...shared}
          checked={value === true || value === 'true'}
          onCheckedChange={save}
        />
      );
    case 'string':
      return <Input {...shared} {...text} placeholder={field.placeholder} />;
    case 'password':
      return (
        <div className="space-y-2">
          <Input
            {...shared}
            {...text}
            placeholder={field.placeholder}
            type={show ? 'text' : 'password'}
            autoComplete="off"
          />
          <Button
            variant="secondary"
            size="sm"
            aria-label={show ? 'Hide secret' : 'Show secret'}
            onClick={() => setShow((prev) => !prev)}
          >
            {show ? 'Hide' : 'Show'}
          </Button>
        </div>
      );
    case 'textarea':
      return (
        <FormField label={field.name} hint={field.description}>
          <textarea
            {...text}
            className={textareaCls}
            placeholder={field.placeholder}
            rows={4}
            disabled={saving}
          />
        </FormField>
      );
    default:
      return (
        <div>Unsupported field type: {(field as { type?: string }).type}</div>
      );
  }
};

/** The configured fields of one section, saved as a document under `<dataAdd>`. */
export const SectionFields = ({
  fields,
  values,
  dataAdd,
}: {
  fields: UIConfigField[];
  values: Record<string, any>;
  dataAdd: string;
}) => {
  const sectionValues = useRef<Record<string, any>>({ ...values });

  const saveServerField = async (key: string, newValue: any) => {
    const nextValues = { ...sectionValues.current, [key]: newValue };
    const res = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ [dataAdd]: nextValues }),
    });
    if (!res.ok) {
      console.error('Failed to save config:', await res.text());
      throw new Error('Failed to save configuration');
    }
    sectionValues.current = nextValues;
  };

  return (
    <div className="flex-1 space-y-6 overflow-y-auto px-6 py-6">
      {fields.map((field) => (
        <section
          key={field.key}
          className="rounded-xl border border-light-200 bg-light-primary/80 p-4 lg:p-6 dark:border-dark-200 dark:bg-dark-primary/80"
        >
          <SectionField
            field={field}
            initialValue={
              (field.scope === 'client'
                ? localStorage.getItem(field.key)
                : values[field.key]) ?? field.default
            }
            dataAdd={dataAdd}
            onSaveServer={saveServerField}
          />
        </section>
      ))}
    </div>
  );
};

const Preferences = (props: {
  fields: UIConfigField[];
  values: Record<string, any>;
}) => <SectionFields {...props} dataAdd="preferences" />;

export default Preferences;
