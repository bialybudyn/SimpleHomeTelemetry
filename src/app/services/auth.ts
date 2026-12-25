import { Injectable, PLATFORM_ID, inject, signal } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { HttpClient, HttpErrorResponse, type HttpInterceptorFn } from '@angular/common/http';
import { firstValueFrom, tap, type Observable } from 'rxjs';
import type { AccountAccess } from '../models/access.models';

export type AccountRole = 'admin' | 'user';

export interface PanelAccount {
  id: number;
  username: string;
  role: AccountRole;
  created_at: number;
  last_login: number | null;
  /** Ograniczenie do pomieszczeń (null = pełny dostęp). */
  access?: AccountAccess | null;
}

export interface PanelSession {
  id: string;
  created_at: number;
  last_seen: number;
  expires_at: number;
  user_agent: string | null;
  ip: string | null;
  current?: boolean;
}

interface MeResponse {
  auth_enabled: boolean;
  user: PanelAccount | null;
  min_password: number;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used: number | null;
}

export interface ActionResult {
  success: boolean;
  message?: string;
}

/** Przejście na stronę logowania z powrotem w to samo miejsce panelu. */
export function goToLogin(): void {
  const here = window.location.pathname + window.location.search;
  window.location.href = here && here !== '/' ? `/login?next=${encodeURIComponent(here)}` : '/login';
}

/** Sesja wygasła albo ktoś wylogował to urządzenie: każde API zwróci 401 → idziemy do logowania. */
export const authInterceptor: HttpInterceptorFn = (req, next) => {
  const browser = isPlatformBrowser(inject(PLATFORM_ID));
  return next(req).pipe(
    tap({
      error: (err: unknown) => {
        if (!browser || !(err instanceof HttpErrorResponse) || err.status !== 401) return;
        if (!req.url.startsWith('/api/') || req.url.startsWith('/api/auth/login')) return;
        if ((err.error as { login?: boolean } | null)?.login) goToLogin();
      },
    }),
  );
};

@Injectable({ providedIn: 'root' })
export class Auth {
  private readonly http = inject(HttpClient);
  private readonly platformId = inject(PLATFORM_ID);

  readonly user = signal<PanelAccount | null>(null);
  readonly enabled = signal<boolean>(false);
  readonly minPassword = signal<number>(8);
  readonly loaded = signal<boolean>(false);

  constructor() {
    if (isPlatformBrowser(this.platformId)) void this.refresh();
  }

  isAdmin(): boolean {
    // Bez kont (panel otwarty) każdy może założyć pierwsze konto administratora
    return !this.enabled() || this.user()?.role === 'admin';
  }

  async refresh(): Promise<void> {
    try {
      const me = await firstValueFrom(this.http.get<MeResponse>('/api/auth/me'));
      this.enabled.set(me.auth_enabled);
      this.user.set(me.user);
      this.minPassword.set(me.min_password || 8);
    } catch {
      // 401 obsługuje interceptor
    } finally {
      this.loaded.set(true);
    }
  }

  async logout(): Promise<void> {
    try {
      await firstValueFrom(this.http.post('/api/auth/logout', {}));
    } catch {
      // i tak przechodzimy do logowania
    }
    window.location.href = '/login?out=1';
  }

  changePassword(current: string, password: string): Promise<ActionResult> {
    return this.call(this.http.post<ActionResult>('/api/auth/password', { current, password }));
  }

  async sessions(): Promise<PanelSession[]> {
    const res = await firstValueFrom(this.http.get<{ sessions: PanelSession[] }>('/api/auth/sessions'));
    return res.sessions ?? [];
  }

  revokeSession(id: string): Promise<ActionResult> {
    return this.call(this.http.delete<ActionResult>(`/api/auth/sessions/${encodeURIComponent(id)}`));
  }

  async tokens(): Promise<ApiToken[]> {
    const res = await firstValueFrom(this.http.get<{ tokens: ApiToken[] }>('/api/auth/tokens'));
    return res.tokens ?? [];
  }

  createToken(name: string): Promise<ActionResult & { token?: string; info?: ApiToken }> {
    return this.call(this.http.post<ActionResult & { token?: string; info?: ApiToken }>('/api/auth/tokens', { name }));
  }

  revokeToken(id: string): Promise<ActionResult> {
    return this.call(this.http.delete<ActionResult>(`/api/auth/tokens/${encodeURIComponent(id)}`));
  }

  async users(): Promise<PanelAccount[]> {
    const res = await firstValueFrom(this.http.get<{ users: PanelAccount[] }>('/api/auth/users'));
    return res.users ?? [];
  }

  async createUser(username: string, password: string, role: AccountRole, access: AccountAccess | null = null): Promise<ActionResult & { user?: PanelAccount }> {
    const res = await this.call(this.http.post<ActionResult & { user?: PanelAccount }>('/api/auth/users', { username, password, role, access }));
    if (res.success) await this.refresh();
    return res;
  }

  updateUser(id: number, patch: { role?: AccountRole; password?: string; access?: AccountAccess | null; username?: string }): Promise<ActionResult> {
    return this.call(this.http.patch<ActionResult>(`/api/auth/users/${id}`, patch));
  }

  deleteUser(id: number): Promise<ActionResult> {
    return this.call(this.http.delete<ActionResult>(`/api/auth/users/${id}`));
  }

  private async call<T extends ActionResult>(req: Observable<T>): Promise<T | ActionResult> {
    try {
      return await firstValueFrom(req);
    } catch (err) {
      const e = err as HttpErrorResponse;
      return { success: false, message: e.error?.message || e.error?.detail || 'Serwer nie odpowiada.' };
    }
  }
}
