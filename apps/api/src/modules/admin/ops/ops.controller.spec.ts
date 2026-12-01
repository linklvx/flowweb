import 'reflect-metadata';
import { RequestMethod, BadRequestException } from '@nestjs/common';
import { PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';
import { AdminGuard } from '../../../auth/admin.guard';
import { OpsController } from './ops.controller';

const ctx = (path: string | undefined, user: any) => ({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => ({ path, user }) }) }) as any;

it('路由 metadata：@Controller("api/admin/ops") + 四方法', () => {
  expect(Reflect.getMetadata(PATH_METADATA, OpsController)).toBe('api/admin/ops');
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.status)).toBe('status');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.status)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.logs)).toBe('logs');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.logs)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.getSettings)).toBe('settings');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.getSettings)).toBe(RequestMethod.GET);
  expect(Reflect.getMetadata(PATH_METADATA, OpsController.prototype.putSettings)).toBe('settings');
  expect(Reflect.getMetadata(METHOD_METADATA, OpsController.prototype.putSettings)).toBe(RequestMethod.PUT);
});

it('AdminGuard 三路径三档：未登录 401、USER/OWNER 403、ADMIN 放行', async () => {
  const guard = new AdminGuard();
  for (const p of ['/api/admin/ops/status', '/api/admin/ops/logs', '/api/admin/ops/settings']) {
    await expect(guard.canActivate(ctx(p, undefined))).rejects.toThrow('未登录');
    await expect(guard.canActivate(ctx(p, { role: 'USER' }))).rejects.toThrow('需要管理员权限');
    await expect(guard.canActivate(ctx(p, { role: 'OWNER' }))).rejects.toThrow('需要管理员权限');
    await expect(guard.canActivate(ctx(p, { role: 'ADMIN' }))).resolves.toBe(true);
  }
});

it('控制器只透传，不吞错；@Body() 参数类型是 unknown（body-param-ratchet 双桶不命中）', async () => {
  const service = { collectStatus: vi.fn().mockResolvedValue({}), readLog: vi.fn().mockRejectedValue(new BadRequestException('未知日志')), readAlertSmsTo: vi.fn(), writeAlertSmsTo: vi.fn() };
  const c = new OpsController(service as any);
  await c.status();
  expect(service.collectStatus).toHaveBeenCalledTimes(1);
  await expect(c.logs('../.env')).rejects.toThrow('未知日志');
  expect(service.readLog).toHaveBeenCalledWith('../.env');
  // 读面同样只透传：getSettings 直落 readAlertSmsTo
  await c.getSettings();
  expect(service.readAlertSmsTo).toHaveBeenCalledTimes(1);
  // 类型面：注入的 unknown 原样下发（运行时透传 + 类型注解由 tsc 校验）
  const payload: unknown = { key: 'ALERT_SMS_TO', value: '' };
  await c.putSettings(payload);
  expect(service.writeAlertSmsTo).toHaveBeenCalledWith(payload);
});
