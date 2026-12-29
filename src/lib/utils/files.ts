import path from 'path';
import fs from 'fs';
import { getEnvOrFile } from '@/lib/config/env';

export const getFileDetails = (fileId: string) => {
  const fileLoc = path.join(
    getEnvOrFile('DATA_DIR') || process.cwd(),
    'data',
    'uploads',
    fileId + '-extracted.json',
  );

  const parsedFile = JSON.parse(fs.readFileSync(fileLoc, 'utf8'));

  return {
    name: parsedFile.title,
    fileId: fileId,
  };
};
