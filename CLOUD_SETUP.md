# クラウド同期・共有（Google ログイン）のセットアップ手順

旅費メモを、Google アカウントでログインして **別の端末で使う／ほかの人と旅行を共有する** ための手順です。
**サーバーを自分で用意する必要はありません**（Google の Firebase を使います。個人・友人グループの範囲なら無料枠で足ります）。
設定しない場合は、これまでどおり「この端末のブラウザ内だけ」で動作します。

## できること

| 機能 | 内容 |
|---|---|
| Google ログイン | パスワード・メールの待ち時間は不要 |
| 端末間の同期 | 同じ Google アカウントなら、別の端末にも旅行が表示される |
| 旅行の共有 | 「招待」ページで招待リンクを発行 → 受け取った人が Google でログインして参加。実費の記録・閲覧が全員でき、変更はほぼリアルタイムに反映 |
| レシート画像の共有 | 「ずっと保存」にした画像が参加者にも共有される（一時保存の画像は共有されません） |
| Google Drive（任意） | 自分のドライブに「旅費メモ」フォルダを作り、レシート画像と旅行データのバックアップを保存（ON/OFF 可） |
| 精算結果を文章でコピー | 精算ページのボタン。LINE などにそのまま貼れる |

## 手順

### 1. Firebase プロジェクトを作る（すでに作成済みなら省略）
1. https://console.firebase.google.com/ に Google アカウントでログインし、「プロジェクトを追加」。
2. 名前を付けて作成します（Google アナリティクスは不要）。

### 2. ログイン方法（Google）を有効にする（すでに設定済みなら省略）
1. 「構築」→「Authentication」→「始める」→「Sign-in method」で **Google** を有効にします。
2. 「設定」→「承認済みドメイン」に、サイトのドメイン（例：`3240683.github.io`）を追加します。

### 3. Firestore のルールを更新する（★共有機能で必須）
「構築」→「Firestore Database」→「ルール」タブの内容を **すべて消して**、次の内容に置き換え、「公開」を押します。
（共有機能を使うための、データを参加者だけに見せるルールです。貼り付けを間違えると保存できなくなるので、全文をそのままコピーしてください）

```
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {

    function signedIn() { return request.auth != null; }

    // 自分のプロフィール・以前の保存場所（本人だけ）
    match /users/{userId}/{document=**} {
      allow read, write: if signedIn() && request.auth.uid == userId;
    }

    // 招待リンク（トークンを知っている人だけが1件読める。一覧は不可）
    match /invites/{token} {
      allow get: if signedIn();
      allow list: if false;
      allow create: if signedIn()
        && request.resource.data.ownerUid == request.auth.uid
        && get(/databases/$(database)/documents/trips/$(request.resource.data.tripId)).data.ownerUid == request.auth.uid;
      allow update: if signedIn()
        && resource.data.ownerUid == request.auth.uid
        && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['active']);
      allow delete: if false;
    }

    // 旅行
    match /trips/{tripId} {
      // （まだ存在しない旅行の確認＝新規作成前の確認も許可。中身は参加者だけが読める）
      allow read: if signedIn() && (resource == null || request.auth.uid in resource.data.memberUids);

      allow create: if signedIn()
        && request.resource.data.ownerUid == request.auth.uid
        && request.resource.data.memberUids == [request.auth.uid];

      allow update: if signedIn() && (
        // (1) 参加者による通常の更新（旅行データ）
        ( request.auth.uid in resource.data.memberUids
          && request.resource.data.ownerUid == resource.data.ownerUid
          && request.resource.data.memberUids == resource.data.memberUids
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['json', 'updatedAt', 'rev']) )
        // (2) オーナーによる削除（印を付ける）・参加者の削除
        || ( resource.data.ownerUid == request.auth.uid
          && request.resource.data.ownerUid == resource.data.ownerUid
          && request.auth.uid in request.resource.data.memberUids
          && request.resource.data.memberUids.hasOnly(resource.data.memberUids)
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['deleted', 'json', 'updatedAt', 'rev', 'memberUids']) )
        // (3) 参加者が自分から抜ける
        || ( request.auth.uid in resource.data.memberUids
          && !(request.auth.uid in request.resource.data.memberUids)
          && request.resource.data.memberUids.hasOnly(resource.data.memberUids)
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['memberUids']) )
        // (4) 招待リンクで参加する（自分だけを追加できる）
        || ( !(request.auth.uid in resource.data.memberUids)
          && request.resource.data.memberUids.hasAll(resource.data.memberUids)
          && request.resource.data.memberUids.size() == resource.data.memberUids.size() + 1
          && request.auth.uid in request.resource.data.memberUids
          && request.resource.data.diff(resource.data).affectedKeys().hasOnly(['memberUids', 'joinToken'])
          && get(/databases/$(database)/documents/invites/$(request.resource.data.joinToken)).data.tripId == tripId
          && get(/databases/$(database)/documents/invites/$(request.resource.data.joinToken)).data.active == true
          && get(/databases/$(database)/documents/invites/$(request.resource.data.joinToken)).data.expiresAt > request.time.toMillis() )
      );
      allow delete: if false;

      // レシート画像（参加者だけ）
      match /receipts/{receiptId} {
        allow read: if signedIn() && request.auth.uid in get(/databases/$(database)/documents/trips/$(tripId)).data.memberUids;
        allow create, update: if signedIn()
          && request.auth.uid in get(/databases/$(database)/documents/trips/$(tripId)).data.memberUids
          && request.resource.data.createdBy == request.auth.uid;
        allow delete: if false;
      }
    }
  }
}
```

### 4. ウェブアプリの設定を貼り付ける（すでに設定済みなら省略）
`firebase-config.js` に `apiKey` / `authDomain` / `projectId` / `appId` を貼り付けます（すでに入力済みのファイルは、**上書きしないでください**）。

### 5. （Google Drive を使う場合だけ）Drive API を有効にする
1. https://console.cloud.google.com/apis/library/drive.googleapis.com を開き、上のプロジェクトバーで **Firebase と同じプロジェクト**（例：`ryohimemo`）を選び、「有効にする」を押します。
2. 初回の接続時に「Google hasn't verified this app（未確認のアプリ）」と出ることがあります。自分用・友人用なら「詳細」→「（アプリ名）に移動」で進めます。
   より確実にするなら、Google Cloud コンソール →「API とサービス」→「OAuth 同意画面」→「テストユーザー」に、使う人のメールアドレスを追加してください。
3. Drive への接続は約1時間で切れます。切れたら、旅行一覧の「Google Drive に接続する」を押すと保存が再開されます。

### 6. ファイルをアップロードする
更新したファイル（返信に一覧があります）をリポジトリに反映します。反映後、ブラウザでサイトを開き直してください（古い表示が残るときは再読み込み）。

### 7. 動作確認
1. 旅行一覧で「Google でログイン」→「今すぐ同期」。
2. 旅行ページの「招待」タブで「招待リンクを発行」→ リンクを別のアカウントの端末（または別のブラウザ）で開き、ログインして参加。
3. どちらかで実費を追加すると、もう一方にも数秒で反映されます。

## 注意
- 同じ項目を2人が同時に編集した場合は、あとから同期した人の値が残ります。別々に追加した実費などは両方残ります。
- 参加者を削除する前に、その人が支払者の実費がないか確認してください（アプリが止めます）。
- 招待リンクを知っている人は参加できます。信頼できる人にだけ送り、不要になったら「リンクを無効にする」を押してください（有効期限は7日間）。
- 旅行データ1件の上限は約900KBです（レシート画像は含まれません）。
- 通知（リマインダーなど）は、各端末で動作します。共有されるのは旅行のデータ本体です。
- 無料枠（Spark プラン）には読み書き回数の上限があります。友人グループでの旅行管理の範囲では、通常は超えません。
