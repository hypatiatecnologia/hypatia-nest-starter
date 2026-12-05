import { ConfigService } from '@nestjs/config';
import { AppConfig } from '../config/configuration';
import { RedisService } from './redis.service';

const disconnect = jest.fn();
jest.mock('ioredis', () => jest.fn().mockImplementation(() => ({ on: jest.fn(), disconnect })));

describe('RedisService lifecycle', () => {
  it('disconnects in onApplicationShutdown, after RabbitMQ drains in onModuleDestroy', () => {
    const config = { get: jest.fn(() => 'redis://localhost:6379') };
    const service = new RedisService(config as unknown as ConfigService<AppConfig, true>);

    expect((service as unknown as { onModuleDestroy?: unknown }).onModuleDestroy).toBeUndefined();
    (service as unknown as { onApplicationShutdown: () => unknown }).onApplicationShutdown();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
