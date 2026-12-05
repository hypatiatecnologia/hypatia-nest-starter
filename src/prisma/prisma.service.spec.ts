import { PrismaService } from './prisma.service';

describe('PrismaService lifecycle', () => {
  it('disconnects in onApplicationShutdown, after the HTTP server is disposed', async () => {
    const service = new PrismaService();
    const disconnect = jest.spyOn(service, '$disconnect').mockResolvedValue(undefined);

    expect((service as unknown as { onModuleDestroy?: unknown }).onModuleDestroy).toBeUndefined();
    await (service as unknown as { onApplicationShutdown: () => unknown }).onApplicationShutdown();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
