# ADR 0009: Rate limit falha aberto quando o storage cai

**Status:** Aceito
**Data:** 2026-12-04

## Contexto

Em produção o `ThrottlerGuard` usa Redis (`ThrottlerStorageRedisService`) para
que o limite valha entre réplicas. Com o Redis fora do ar, cada requisição
esperava até 5 s (`commandTimeout`) e terminava em 500: a API inteira caía por
causa de uma proteção, não de uma dependência de negócio.

## Decisão

Envolver o storage em `FailOpenThrottlerStorage`
(`src/common/throttling/fail-open-throttler-storage.ts`): erro ou demora acima de
500 ms deixa a requisição passar sem contagem e registra `warn`.

## Alternativas consideradas

1. **Fail-closed rápido** (503 imediato): mais seguro contra abuso, mas derruba a
   API durante qualquer blip do Redis.
2. **Manter e documentar:** latência de 5 s e 500 em toda rota.

## Consequências

- Durante a queda do Redis não há rate limit; a autenticação continua ativa.
- A readiness (`/health/ready`) já reporta `redis: error`, então a queda fica
  visível e o orquestrador pode tirar a instância do balanceamento.
- Serviços com rota sensível a brute force que precisem de limite garantido
  devem aplicar uma proteção própria nessa rota.
