// apps/api/src/modules/admin/ops/ops.controller.ts
// admin 运维控制台四端点（status/logs/settings 读 + settings 写）。守卫=全局 AuthGuard（session）
// + AdminGuard（/api/admin/* path 门）——域内惯例，零本文件守卫装饰；handler 只透传 service 不吞错。
import { Body, Controller, Get, Put, Query } from '@nestjs/common';
import { OpsService } from './ops.service';

@Controller('api/admin/ops')
export class OpsController {
  constructor(private readonly service: OpsService) {}

  @Get('status')
  status() { return this.service.collectStatus(); }

  @Get('logs')
  logs(@Query('name') name: string) { return this.service.readLog(name); }

  @Get('settings')
  getSettings() { return this.service.readAlertSmsTo(); }

  // @Body() body: unknown 是硬要求（body-param-ratchet：unknown 不进 inline 也不进 dtoNoPipe）
  @Put('settings')
  putSettings(@Body() body: unknown) { return this.service.writeAlertSmsTo(body); }
}
