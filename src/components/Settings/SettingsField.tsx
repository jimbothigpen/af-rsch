'use client';

import { UIConfigField } from '@/lib/config/types';
import { useState } from 'react';
import {
  Button,
  FormField,
  Input,
  Select,
  Switch,
  Textarea,
  useTheme,
} from '@agent-fabric/core/ui';
import { toast } from 'sonner';
import { Eye, EyeOff, Loader2 } from 'lucide-react';

type SetTheme = ReturnType<typeof useTheme>['setMode'];

export async function saveSettingsValue(
  field: UIConfigField,
  dataAdd: string,
  value: any,
  setTheme?: SetTheme,
) {
  if (field.type === 'password' && value === '********') return;

  if (field.scope === 'client') {
    localStorage.setItem(field.key, String(value));
    if (field.key === 'theme') setTheme?.(value);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event('client-config-changed'));
    }
    return;
  }

  const res = await fetch('/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key: `${dataAdd}.${field.key}`, value }),
  });
  if (!res.ok) {
    console.error('Failed to save config:', await res.text());
    throw new Error('Failed to save configuration');
  }
}

const SettingsField = ({
  field,
  value,
  dataAdd,
}: {
  field: UIConfigField;
  value: any;
  dataAdd: string;
}) => {
  const [val, setVal] = useState(value);
  const [loading, setLoading] = useState(false);
  const [show, setShow] = useState(false);
  const { setMode: setTheme } = useTheme();
  const id = `settings-${dataAdd}-${field.key}`;

  const handleSave = async (newValue: any) => {
    if (field.type === 'password' && newValue === '********') return;
    setLoading(true);
    setVal(newValue);
    try {
      await saveSettingsValue(field, dataAdd, newValue, setTheme);
    } catch (error) {
      console.error('Error saving config:', error);
      toast.error('Failed to save configuration.');
    } finally {
      setTimeout(() => setLoading(false), 150);
    }
  };

  const control = () => {
    switch (field.type) {
      case 'select':
        return (
          <Select
            id={id}
            value={val}
            onChange={(event) => handleSave(event.target.value)}
            options={field.options.map((option) => ({
              value: option.value,
              label: option.name,
            }))}
            disabled={loading}
          />
        );
      case 'switch':
        return (
          <Switch
            id={id}
            checked={val === true || val === 'true'}
            onCheckedChange={handleSave}
            disabled={loading}
          />
        );
      case 'textarea':
        return (
          <Textarea
            id={id}
            value={val ?? field.default ?? ''}
            onChange={(event) => setVal(event.target.value)}
            onBlur={(event) => handleSave(event.target.value)}
            placeholder={field.placeholder}
            rows={4}
            disabled={loading}
          />
        );
      case 'string':
      case 'password':
        return (
          <div className="flex items-center gap-2">
            <Input
              id={id}
              wrapperClassName="flex-1"
              value={val ?? field.default ?? ''}
              onChange={(event) => setVal(event.target.value)}
              onBlur={(event) => handleSave(event.target.value)}
              placeholder={field.placeholder}
              type={field.type === 'password' && !show ? 'password' : 'text'}
              autoComplete={field.type === 'password' ? 'off' : undefined}
              disabled={loading}
            />
            {field.type === 'password' && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setShow((prev) => !prev)}
                aria-label={show ? 'Hide secret' : 'Show secret'}
              >
                {show ? (
                  <EyeOff className="h-4 w-4" />
                ) : (
                  <Eye className="h-4 w-4" />
                )}
              </Button>
            )}
          </div>
        );
      default:
        return (
          <div>Unsupported field type: {(field as { type?: string }).type}</div>
        );
    }
  };

  return (
    <section className="rounded-xl border border-light-200 bg-light-primary/80 p-4 lg:p-6 transition-colors dark:border-dark-200 dark:bg-dark-primary/80">
      <FormField label={field.name} htmlFor={id} hint={field.description}>
        {control()}
        {loading && (
          <Loader2
            className="h-4 w-4 animate-spin"
            aria-label="Saving configuration"
          />
        )}
      </FormField>
    </section>
  );
};

export default SettingsField;
