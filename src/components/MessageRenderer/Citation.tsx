const isSafeCitationHref = (href: string): boolean => {
  if (!href || typeof href !== 'string') return false;
  const trimmed = href.trim();
  if (trimmed.startsWith('file_id://')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

const Citation = ({
  href,
  children,
}: {
  href: string;
  children: React.ReactNode;
}) => {
  if (!isSafeCitationHref(href)) {
    return (
      <span className="bg-light-secondary dark:bg-dark-secondary px-1 rounded ml-1 text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 relative">
        {children}
      </span>
    );
  }

  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="bg-light-secondary dark:bg-dark-secondary px-1 rounded ml-1 no-underline text-xs text-af-dark-primary/70 dark:text-af-light-primary/70 relative"
    >
      {children}
    </a>
  );
};

export default Citation;
