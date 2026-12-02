import { NextRequest, NextResponse } from 'next/server';
import {
  BootstrapConfig,
  getRedactedBootstrapConfig,
  isInfraConfigLocked,
  saveBootstrapConfig,
} from '@/lib/config/bootstrap';
import { dbRepo } from '@/lib/db';
import { checkRedisHealth } from '@/lib/cache';
import { getBlobStorage } from '@/lib/storage';
import { requireAdmin } from '@/lib/auth/session';

export const dynamic = 'force-dynamic';

export const GET = async (req: NextRequest) => {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    const config = getRedactedBootstrapConfig();
    const [database, redis, storage] = await Promise.all([
      dbRepo.healthCheck(),
      checkRedisHealth(),
      getBlobStorage().healthCheck(),
    ]);

    return NextResponse.json(
      {
        config,
        status: {
          database,
          redis,
          storage,
        },
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error fetching infrastructure config/status:', err);
    return NextResponse.json(
      { message: 'Failed to load infrastructure configuration.' },
      { status: 500 },
    );
  }
};

export const POST = async (req: NextRequest) => {
  const auth = await requireAdmin(req);
  if (!auth.ok) return auth.response;

  try {
    if (isInfraConfigLocked()) {
      return NextResponse.json(
        {
          message:
            'Infrastructure bootstrap configuration is locked by INFRA_CONFIG_LOCKED=true.',
        },
        { status: 403 },
      );
    }

    const body = (await req.json()) as Partial<BootstrapConfig>;
    saveBootstrapConfig(body);

    return NextResponse.json(
      {
        config: getRedactedBootstrapConfig(),
        restartRequired: true,
        message:
          'Infrastructure settings saved. Restart or roll the service to apply backend changes.',
      },
      { status: 200 },
    );
  } catch (err) {
    console.error('Error saving infrastructure config:', err);
    return NextResponse.json(
      {
        message:
          err instanceof Error
            ? err.message
            : 'Failed to save infrastructure configuration.',
      },
      { status: 500 },
    );
  }
};
