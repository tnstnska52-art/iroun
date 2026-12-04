import {afterEach,describe,expect,it,vi} from "vitest";
const mocks=vi.hoisted(()=>({
 ready:vi.fn(),run:vi.fn().mockResolvedValue({}),biz:vi.fn(()=>({ready:false,intervalMinutes:60})),runBiz:vi.fn().mockResolvedValue({}),
 push:vi.fn(),aiReady:vi.fn(),runAi:vi.fn(async()=>({processed:{new:0,unprocessed:0,changed:0}})),dedupe:vi.fn().mockResolvedValue({}),
}));
vi.mock("./public-feeds",()=>({publicFeedScheduleReady:mocks.ready,runPublicFeed:mocks.run}));
vi.mock("./official-feed",()=>({bizinfoFeedConfiguration:mocks.biz,runBizinfoFeed:mocks.runBiz}));
vi.mock("./push-delivery",()=>({deliverDeadlines:mocks.push,checkPushReceipts:vi.fn()}));
vi.mock("./logger",()=>({logger:{info:vi.fn(),warn:vi.fn()}}));
vi.mock("./ai-structure",()=>({AI_INTERVAL_MINUTES:60,aiReady:mocks.aiReady,runAiStructuring:mocks.runAi}));
vi.mock("./bulk-feeds",()=>({gov24BulkReady:()=>false,kstartupReady:()=>false,hideDuplicates:mocks.dedupe}));
vi.mock("./bizinfo-archive",()=>({runBizinfoArchive:vi.fn().mockResolvedValue({})}));
vi.mock("./crm-contracts",()=>({crmSyncReady:()=>false}));
vi.mock("./check-leads",()=>({checkLeadReady:()=>false}));
vi.mock("./contract-notices",()=>({runContractNotices:vi.fn().mockResolvedValue({})}));
vi.mock("@workspace/db",()=>({pool:{query:vi.fn().mockResolvedValue({rows:[{r:null}]})}}));
import {collectAll,startServiceScheduler} from "./service-scheduler";
afterEach(()=>{
 vi.useRealTimers();vi.unstubAllEnvs();vi.clearAllMocks();
 mocks.aiReady.mockReset();mocks.biz.mockReset();mocks.ready.mockReset();mocks.runAi.mockReset();
});
describe("개발 주기수집 정지와 준비 차단",()=>{
 it("준비 없는 공급자와 실제 푸시를 시작하지 않음",async()=>{
  vi.useFakeTimers();vi.stubEnv("IROUN_OFFICIAL_FEEDS_ENABLED","true");vi.stubEnv("IROUN_PUSH_SEND_ENABLED","false");mocks.ready.mockReturnValue(false);
  const stop=startServiceScheduler();await vi.advanceTimersByTimeAsync(7200000);stop();
  expect(mocks.run).not.toHaveBeenCalled();expect(mocks.push).not.toHaveBeenCalled();
 });
 it("준비된 공급자만 실행하고 정리 후 새 수집 없음",async()=>{
  vi.useFakeTimers();vi.stubEnv("IROUN_OFFICIAL_FEEDS_ENABLED","true");vi.stubEnv("IROUN_PUSH_SEND_ENABLED","false");vi.stubEnv("IROUN_FEED_INTERVAL_MINUTES","60");
  mocks.ready.mockImplementation(s=>s==="gov24");
  const stop=startServiceScheduler();await vi.advanceTimersByTimeAsync(3600000);
  expect(mocks.run).toHaveBeenCalledTimes(1);expect(mocks.run).toHaveBeenCalledWith("gov24");
  stop();await vi.advanceTimersByTimeAsync(7200000);expect(mocks.run).toHaveBeenCalledTimes(1);
 });
 it("AI를 켜도 서버 시작과 일반 수집은 Claude를 호출하지 않음",async()=>{
  vi.useFakeTimers();
  mocks.aiReady.mockReturnValue(true);
  mocks.biz.mockReturnValue({ready:true,intervalMinutes:90});
  mocks.runAi.mockResolvedValueOnce({processed:{new:1,unprocessed:0,changed:0}});
  const stop=startServiceScheduler();
  await collectAll();
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.runBiz).toHaveBeenCalledTimes(2);
  expect(mocks.dedupe).toHaveBeenCalledTimes(2);
  expect(mocks.runAi).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(3599999);
  expect(mocks.runAi).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.runAi).toHaveBeenCalledTimes(1);
  expect(mocks.runBiz).toHaveBeenCalledTimes(2);
  expect(mocks.dedupe).toHaveBeenCalledTimes(3);
  stop();await vi.advanceTimersByTimeAsync(7200000);
  expect(mocks.runAi).toHaveBeenCalledTimes(1);
 });
 it("AI 중지 중에도 시작 시와 설정된 주기에 일반 수집 유지",async()=>{
  vi.useFakeTimers();
  mocks.aiReady.mockReturnValue(false);
  mocks.biz.mockReturnValue({ready:true,intervalMinutes:90});
  const stop=startServiceScheduler();
  await vi.advanceTimersByTimeAsync(5400000);
  expect(mocks.runBiz).toHaveBeenCalledTimes(2);
  expect(mocks.runAi).not.toHaveBeenCalled();
  stop();
 });
});
