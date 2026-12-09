import { Controller, Get } from '@nestjs/common';
import { Public } from './auth';

@Controller()
export class HealthController {
  @Public()
  @Get('health')
  health(): { ok: true; ts: string } {
    return { ok: true, ts: new Date().toISOString() };
  }
}
