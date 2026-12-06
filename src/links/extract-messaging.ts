// `message` endpoints: Kafka, SQS/SNS, RabbitMQ, Redis pub/sub, NestJS microservice patterns. Producers provide, consumers consume.
import { type EndpointFact, snippetOf } from './model.ts';

const lineOf = (text: string, idx: number) => text.slice(0, idx).split('\n').length;
const CODE = /^(typescript|tsx|javascript|jsx|vue|svelte|python|ruby|java|kotlin|c_sharp|swift|go|php)$/;
const NAME = String.raw`["'\x60]([\w.:/-]{2,})["'\x60]`;

type Rule = [RegExp, 'provides' | 'consumes', string];
const RULES: Rule[] = [
  [new RegExp(String.raw`\.send\(\s*\{\s*topic:\s*` + NAME, 'g'), 'provides', 'Kafka producer'],
  [new RegExp(String.raw`(?:kafkaTemplate|KafkaTemplate|producer|kafkaProducer)\.(?:send|produce)\(\s*(?:topic\s*=\s*)?` + NAME, 'g'), 'provides', 'Kafka producer'],
  [new RegExp(String.raw`\.subscribe\(\s*\{\s*topics?:\s*\[?\s*` + NAME, 'g'), 'consumes', 'Kafka consumer'],
  [new RegExp(String.raw`(?:consumer|kafkaConsumer)\.subscribe\(\s*\[\s*` + NAME, 'g'), 'consumes', 'Kafka consumer'],
  [new RegExp(String.raw`@KafkaListener\([^)]*?topics\s*=\s*\{?\s*` + NAME, 'g'), 'consumes', 'Kafka listener'],
  [new RegExp(String.raw`KafkaConsumer\(\s*` + NAME, 'g'), 'consumes', 'Kafka consumer'],
  [new RegExp(String.raw`\.sendToQueue\(\s*` + NAME, 'g'), 'provides', 'RabbitMQ producer'],
  [new RegExp(String.raw`(?:channel|ch)\.publish\(\s*` + NAME, 'g'), 'provides', 'RabbitMQ publish'],
  [new RegExp(String.raw`(?:channel|ch)\.consume\(\s*` + NAME, 'g'), 'consumes', 'RabbitMQ consumer'],
  [new RegExp(String.raw`basic_publish\([^)]*?routing_key\s*=\s*` + NAME, 'g'), 'provides', 'RabbitMQ publish'],
  [new RegExp(String.raw`basic_consume\([^)]*?queue\s*=\s*` + NAME, 'g'), 'consumes', 'RabbitMQ consumer'],
  [new RegExp(String.raw`@RabbitListener\([^)]*?queues\s*=\s*\{?\s*` + NAME, 'g'), 'consumes', 'RabbitMQ listener'],
  [new RegExp(String.raw`(?:rabbitTemplate|amqpTemplate)\.convertAndSend\(\s*` + NAME, 'g'), 'provides', 'RabbitMQ publish'],
  [new RegExp(String.raw`routing_key:\s*` + NAME, 'g'), 'provides', 'Bunny publish'],
  [new RegExp(String.raw`@SqsListener\(\s*(?:value\s*=\s*)?\{?\s*` + NAME, 'g'), 'consumes', 'SQS listener'],
  [new RegExp(String.raw`@(?:EventPattern|MessagePattern)\(\s*` + NAME, 'g'), 'consumes', 'NestJS microservice handler'],
  [new RegExp(String.raw`(?:redis|publisher|pub|client|redisClient)\.publish\(\s*` + NAME, 'g'), 'provides', 'Redis publish'],
  [new RegExp(String.raw`(?:redis|subscriber|sub|client|redisClient|pubsub)\.p?subscribe\(\s*` + NAME, 'g'), 'consumes', 'Redis subscribe'],
];

export function messagingEndpoints(text: string, lang: string): EndpointFact[] {
  if (!CODE.test(lang)) return [];
  const out: EndpointFact[] = [];
  const lines = text.split('\n');
  const add = (role: 'provides' | 'consumes', name: string, idx: number, via: string) => {
    const line = lineOf(text, idx);
    out.push({ kind: 'message', role, key: `topic:${name}`, line, snippet: snippetOf(lines[line - 1] ?? ''), meta: { via } });
  };
  for (const [re, role, via] of RULES) for (const m of text.matchAll(re)) add(role, m[1]!, m.index!, via);
  // NestJS ClientProxy.emit/send only when the file uses @nestjs/microservices (socket.io emit is not a queue).
  if (/@nestjs\/microservices/.test(text)) for (const m of text.matchAll(new RegExp(String.raw`\.(?:emit|send)\(\s*` + NAME, 'g'))) add('provides', m[1]!, m.index!, 'NestJS ClientProxy');
  // SQS/SNS: queue/topic name from the URL/ARN literal, or the env var that holds it.
  for (const m of text.matchAll(/(QueueUrl|TopicArn|queue_url|topic_arn|QueueName)\s*[:=]\s*([^,}\n)]+)/g)) {
    const v = m[2]!.trim();
    const lit = v.match(/["'`][^"'`]*?([\w-]+)["'`]$/)?.[1];
    const env = v.match(/(?:process\.env\.|os\.environ\[["']|os\.getenv\(["']|ENV\[["'])([A-Z][A-Z0-9_]+)/)?.[1];
    const name = lit ?? (env ? `$${env}` : null);
    if (!name) continue;
    const window = text.slice(Math.max(0, m.index! - 300), m.index! + 300);
    const consumer = /receiveMessage|ReceiveMessageCommand|receive_message|subscribe/i.test(window);
    const producer = /sendMessage|SendMessageCommand|send_message|publish|PublishCommand/i.test(window);
    if (consumer) add('consumes', name, m.index!, /sns|Topic/i.test(m[1]!) ? 'SNS subscriber' : 'SQS consumer');
    if (producer || !consumer) add('provides', name, m.index!, /sns|Topic/i.test(m[1]!) ? 'SNS publisher' : 'SQS producer');
  }
  return out;
}
