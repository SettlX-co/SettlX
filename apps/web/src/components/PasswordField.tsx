import { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useTranslation } from 'react-i18next';

type Props = {
  value: string;
  onChange: (value: string) => void;
  autoComplete?: string;
  autoFocus?: boolean;
  required?: boolean;
  minLength?: number;
};

export function PasswordField({ value, onChange, autoComplete, autoFocus, required, minLength }: Props) {
  const { t } = useTranslation();
  const [revealed, setRevealed] = useState(false);

  return (
    <div className="relative">
      <input
        className="field w-full pr-10"
        type={revealed ? 'text' : 'password'}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        autoComplete={autoComplete}
        autoFocus={autoFocus}
        required={required}
        minLength={minLength}
      />
      <button
        type="button"
        onClick={() => setRevealed((v) => !v)}
        className="icon-btn absolute right-1.5 top-1/2 -translate-y-1/2"
        title={revealed ? t('common.hidePassword') : t('common.showPassword')}
        aria-label={revealed ? t('common.hidePassword') : t('common.showPassword')}
        tabIndex={-1}
      >
        {revealed ? <EyeOff size={15} /> : <Eye size={15} />}
      </button>
    </div>
  );
}
