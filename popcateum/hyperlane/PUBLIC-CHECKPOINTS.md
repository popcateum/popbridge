# Hyperlane 외부 Relayer용 서명 공개

공식 Registry에 체인 정보를 올리는 절차와 체크포인트를 공개하는 절차는 독립적이다. 자체 PopBridge 노드끼리는 기존 로컬 파일과 mTLS를 계속 쓴다. 외부 Hyperlane Relayer가 검증자의 서명을 가져가야 할 때만 검증자별·출발 체인별로 `publish`를 실행한다. 공개된 서명이 수신 ISM의 정족수에 도달해야 하고, 중계자는 별도로 해당 경로와 가스비 정책을 지원해야 한다.

## 준비

1. Rust Validator를 먼저 가동한다. `state/checkpoints/<domain>/<소문자 주소>/announcement.json`은 Rust가 서명한 로컬 파일이어야 한다. 피어에서 복제한 체크포인트만으로는 게시할 수 없다.
2. 공개 체크포인트 전용 S3 버킷을 사용한다. 버킷을 다른 비공개 데이터와 공유하지 않는다. 각 검증자와 체인에 고유한 경로를 할당한다. 익명 사용자가 공개 객체를 읽고 없는 키에 대해 HTTP 404를 받아야 한다. [AWS GetObject 규칙](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)에 따라 `s3:ListBucket` 권한이 없을 때 403이 반환될 수 있다. 403이 발생하면 동기화를 중단한다. **공개 쓰기 권한을 부여하지 않는다.**
3. [조건부 업로드](https://docs.aws.amazon.com/cli/latest/reference/s3api/put-object.html)를 지원하는 AWS CLI v2를 준비한다. 발행자에게 해당 경로에 대한 `s3:PutObject`만 부여한다. CLI에 전달하는 환경 변수는 `HOME`, `PATH`, `AWS_PROFILE`과 고정된 엔드포인트 설정뿐이다. 자격 증명은 전용 AWS 프로필로 관리한다. 일반 동기화 프로세스에는 검증자 키와 RPC를 제공할 필요가 없다.
4. 아래 두 필드를 해당 출발 체인의 기존 `validator` 설정에 추가한다. 주소는 `validators`에 등록된 본인 주소로 교체한다. URI 형식은 `s3://버킷/리전[/폴더]`다. 리전 문자열은 객체 키에 포함되지 않는다.

```json
{
  "publicAddress": "REPLACE_VALIDATOR_ADDRESS",
  "publicLocation": "s3://example-bucket/ap-northeast-2/popcateum/operator-1"
}
```

## 최초 서명과 온체인 공지

`--once --announce`는 실제로 공개 S3에 쓰며 저장 비용과 요청 비용이 발생한다. 대상 버킷과 URI의 소유권을 확인한 뒤 해당 체인의 `validator.keyEnv`와 [RPC 설정](RPC.md)의 `rpcEnv` 또는 `rpcPool`이 가리키는 값으로 실행한다.

```sh
export AWS_PROFILE=popbridge-public
./popbridge publish --config "$CFG" --chain popcateum --once --announce
```

이 명령은 배포 정보와 공지 해시를 검사하고 `ValidatorAnnounce.announce`를 시뮬레이션한다. 발행자는 공지에 서명하고 S3에 `announcement.json`을 게시한다. **서명이 공개되는 순간 누구나 해당 위치를 온체인에 공지할 수 있다.** 기존에 공지된 위치는 컨트랙트에 남으므로 버킷과 경로를 다른 소유자에게 넘기지 않는다.

명령 자체는 트랜잭션을 전송하지 않는다. 출력의 `transaction`에서 출발 체인 ID, ValidatorAnnounce 주소, 데이터와 금액 0을 확인한 뒤 해당 체인의 가스비를 낼 지갑으로 제출한다. 이미 등록된 경우 `transaction`은 `null`이다. `latestIndex`가 `null`이면 아직 서명한 메시지가 없다.

## 상시 동기화

```sh
./popbridge publish --config "$CFG" --chain popcateum
```

한 번만 동기화하려면 `--once`를 붙인다. 처음 서명한 뒤에는 `--announce`를 생략한다. 프로세스는 5초마다 로컬 인덱스를 읽고 새 메시지에 대해 다음 동작을 수행한다.

- 기존 공개 공지와 최근 체크포인트를 시작 시 대조한다. 체크포인트의 도메인, 훅, 인덱스, 메시지 ID, 머클 루트, 서명을 검증하고 서명된 필드만 `checkpoint_<index>_with_id.json`에 게시한다.
- 누락 없이 게시한 뒤에만 `checkpoint_latest_index.json`을 조건부로 갱신한다. 일시적인 실패 후 재시작하면 이미 게시한 동일한 파일은 재사용한다. 다른 내용이 있거나 인덱스가 후퇴하면 멈춘다.
- 로컬 재구성 경보를 발견하면 이미 초기화한 경로에 `reorg_flag.json` 중지 표시를 게시하고 종료한다. 상세 RPC 기록은 게시하지 않는다. 네트워크 장애 시 경보가 전달되지 않을 수 있으므로 종료와 동기화 지연을 별도로 감시한다. 경보가 발생하면 운영자들이 해당 경로를 중지하고 원인을 조사한다.

이 명령은 Amazon S3를 지원한다. 외부 Relayer의 접근 방식은 [Hyperlane Validator 문서](https://docs.hyperlane.xyz/docs/operate/validators/run-validators)를 참고한다. 로컬 테스트는 실제 Rust 체크포인트와 Anvil 컨트랙트를 사용하며 S3는 모의 저장소로 대체한다.
