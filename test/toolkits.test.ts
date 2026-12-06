// One fixture per language/toolkit: symbols with class context, screens, fields and their rules, routes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile } from '../src/parse/index.ts';
import type { FieldFact, FileFacts } from '../src/domain.ts';

const ctx = { platformHint: 'web' as const };
const rules = (f: FieldFact | undefined) => (f?.conditions ?? []).map((c) => `${c.effect}:${c.expression}`).sort();
const field = (f: FileFacts, name: string) => f.screens.flatMap((s) => s.fields).find((x) => x.name === name);
const sym = (f: FileFacts, k: string) => f.symbols.find((s) => `${s.className ?? ''}.${s.name ?? ''}` === k);
const routes = (f: FileFacts) => f.symbols.filter((s) => s.flavor === 'route').map((s) => `${s.name} ${s.signature.split('→ ')[1]?.split(' (')[0]}`);

test('Ruby (real parser): class context, docs, Rails model refs and controller actions', async () => {
  const f = await parseFile('app/models/user.rb', `# A customer account.\nclass User < ApplicationRecord\n  has_many :posts\n  belongs_to :team, class_name: "Organization"\n  attr_accessor :nickname\n  # Display name\n  def name = "#{first} #{last}"\n  def self.admins\n    where(admin: true)\n  end\nend\n`, ctx);
  const u = f.symbols.find((s) => s.kind === 'class')!;
  assert.equal(u.flavor, 'model');
  assert.equal(u.doc, 'A customer account.');
  assert.deepEqual(u.members.sort(), ['nickname', 'posts', 'team']);
  assert.ok(u.typeRefs.includes('Post') && u.typeRefs.includes('Organization'));
  assert.equal(sym(f, 'User.name')?.doc, 'Display name');
  assert.equal(sym(f, 'User.admins')?.kind, 'method');
  const c = await parseFile('app/controllers/admin/posts_controller.rb', `module Admin\n  class PostsController < ApplicationController\n    def index; end\n    def show; end\n    private\n    def post_params; end\n  end\nend\n`, ctx);
  assert.deepEqual(c.symbols.filter((s) => s.flavor === 'action').map((s) => s.name), ['index', 'show']);
  assert.equal(sym(c, 'PostsController.post_params')?.flavor, 'method');
});

test('Rails routes.rb: resources/only/nesting/namespace/verbs/root', async () => {
  const f = await parseFile('config/routes.rb', `Rails.application.routes.draw do\n  root "home#index"\n  resources :posts, only: [:index, :show] do\n    resources :comments, only: [:create]\n  end\n  resource :session, only: [:new, :destroy]\n  namespace :admin do\n    resources :users, except: [:destroy, :new, :edit, :show]\n  end\n  get "about", to: "pages#about"\n  post "/search" => "search#run"\nend\n`, ctx);
  assert.deepEqual(routes(f).sort(), [
    'DELETE /session sessions#destroy', 'GET / home#index', 'GET /about pages#about', 'GET /admin/users admin/users#index', 'GET /posts posts#index', 'GET /posts/:id posts#show',
    'GET /session/new sessions#new', 'PATCH /admin/users/:id admin/users#update', 'POST /admin/users admin/users#create', 'POST /posts/:post_id/comments comments#create', 'POST /search search#run',
  ].sort());
  assert.equal(f.symbols.find((s) => s.name === 'GET /admin/users')?.className, 'Admin::UsersController');
});

test('Rails ERB: form helpers with conditions, if/unless blocks that survive do-blocks', async () => {
  const f = await parseFile('app/views/users/_form.html.erb', `<%= form_with(model: user) do |form| %>\n  <%= form.label :email, "Email address" %>\n  <%= form.email_field :email, required: true %>\n  <% if current_user.admin? %>\n    <% user.roles.each do |r| %><span><%= r %></span><% end %>\n    <%= form.check_box :admin, disabled: user == current_user %>\n  <% else %>\n    <%= form.text_field :nickname %>\n  <% end %>\n  <% unless user.persisted? %><input type="password" name="pw"><% end %>\n  <%= form.submit "Save" %>\n<% end %>\n`, ctx);
  const s = f.screens[0]!;
  assert.equal(s.framework, 'rails-erb');
  assert.deepEqual(rules(field(f, 'email')), ['required:true']);
  assert.equal(field(f, 'email')!.label, 'Email address');
  assert.deepEqual(rules(field(f, 'admin')), ['disabled:user == current_user', 'shown:current_user.admin?']);
  assert.deepEqual(rules(field(f, 'nickname')), ['shown:!current_user.admin?']);
  assert.deepEqual(rules(field(f, 'pw')), ['shown:!user.persisted?']);
  assert.equal(field(f, 'Save')?.control, 'rails:submit');
});

test('Python: docstrings + class context; Django form; Flask route; urls.py', async () => {
  const f = await parseFile('app/forms.py', `from django import forms\nclass SignupForm(forms.ModelForm):\n    """Sign up."""\n    email = forms.EmailField(label="Email")\n    bio = forms.CharField(required=False, widget=forms.Textarea)\n    class Meta:\n        model = User\n        fields = ["email", "bio", "country"]\n    def __init__(self, *a, **k):\n        super().__init__(*a, **k)\n        if self.instance.pk:\n            self.fields["email"].disabled = True\n`, ctx);
  assert.equal(f.symbols.find((s) => s.className === 'SignupForm' && s.kind === 'class')?.doc, 'Sign up.');
  assert.equal(sym(f, 'SignupForm.__init__')?.kind, 'method');
  assert.deepEqual(rules(field(f, 'email')), ['disabled:self.instance.pk', 'required:true']);
  assert.deepEqual(rules(field(f, 'bio')), []);
  assert.equal(field(f, 'country')?.control, 'model-field');
  const fl = await parseFile('app/routes.py', `from flask import Flask\napp = Flask(__name__)\n@app.route("/login", methods=["GET", "POST"])\ndef login():\n    pass\n@bp.get("/u/<id>")\ndef user(id): ...\n`, ctx);
  assert.deepEqual(routes(fl).sort(), ['GET /login login', 'GET /u/<id> user', 'POST /login login']);
  const u = await parseFile('blog/urls.py', `from django.urls import path\nfrom . import views\nurlpatterns = [path("posts/<int:pk>/", views.PostDetail.as_view()), path("", views.index)]\n`, ctx);
  assert.deepEqual(routes(u).sort(), ['ALL / views.index', 'ALL /posts/<int:pk>/ views.PostDetail']);
});

test('Streamlit, Tkinter, PyQt (code + toggles) and Qt Designer .ui', async () => {
  const st = await parseFile('pages/1_Chat.py', `import streamlit as st\nkey = st.text_input("API key", type="password")\nif key:\n    q = st.text_area("Question", disabled=not key)\nelse:\n    st.button("Get a key")\n`, ctx);
  assert.equal(st.screens[0]!.route, '/Chat');
  assert.deepEqual(rules(field(st, 'q')), ['disabled:not key', 'shown:key']);
  assert.deepEqual(rules(field(st, 'Get a key')), ['shown:!key']);
  const tk = await parseFile('app.py', `import tkinter as tk\nclass App(tk.Tk):\n    def __init__(self):\n        super().__init__()\n        self.name = tk.Entry(self)\n        self.go = tk.Button(self, text="Go", state=tk.DISABLED)\n    def on_change(self):\n        if self.name.get():\n            self.go.config(state=tk.NORMAL)\n`, ctx);
  assert.equal(tk.screens[0]!.name, 'App');
  assert.deepEqual(rules(field(tk, 'go')), ['disabled:true']);
  assert.deepEqual(tk.domToggles.map((t) => `${t.domId}:${t.condition.effect}:${t.condition.expression}`), ['go:enabled:self.name.get()']);
  const qt = await parseFile('win.py', `from PySide6.QtWidgets import QDialog, QLineEdit, QPushButton\nclass Login(QDialog):\n    def __init__(self):\n        self.user = QLineEdit()\n        self.user.setPlaceholderText("User name")\n        self.ok = QPushButton("OK")\n        self.ok.setEnabled(False)\n        self.user.textChanged.connect(lambda t: self.ok.setEnabled(bool(t)))\n`, ctx);
  assert.equal(qt.screens[0]!.framework, 'pyside');
  assert.equal(field(qt, 'user')!.label, 'User name');
  assert.ok(qt.domToggles.some((t) => t.domId === 'ok' && t.condition.effect === 'enabled' && t.condition.expression === 'bool(t)'));
  const ui = await parseFile('login.ui', `<?xml version="1.0"?><ui version="4.0"><class>LoginDialog</class><widget class="QDialog" name="LoginDialog"><layout class="QFormLayout"><item><widget class="QLabel" name="l"><property name="text"><string>&amp;Password</string></property><property name="buddy"><cstring>pw</cstring></property></widget></item><item><widget class="QLineEdit" name="pw"><property name="echoMode"><enum>QLineEdit::Password</enum></property></widget></item><item><widget class="QPushButton" name="go"><property name="enabled"><bool>false</bool></property><property name="text"><string>Go</string></property></widget></item></layout></widget></ui>`, ctx);
  assert.equal(ui.screens[0]!.name, 'LoginDialog');
  assert.equal(field(ui, 'pw')!.label, 'Password');
  assert.deepEqual(rules(field(ui, 'go')), ['disabled:true']);
});

test('C#: modern grammar (file-scoped namespace, records), WinForms designer, ASP.NET routes', async () => {
  const cs = await parseFile('Models/Order.cs', `namespace Shop;\n/// <summary>An order.</summary>\npublic record Order(int Id, string Email);\npublic class Cart { public List<Order> Items { get; set; } = new(); public void Add(Order o) {} }\n`, ctx);
  assert.equal(cs.symbols.find((s) => s.className === 'Order')?.flavor, 'record');
  assert.equal(sym(cs, 'Cart.Add')?.kind, 'method');
  const wf = await parseFile('Form1.Designer.cs', `partial class Form1 {\n private void InitializeComponent() {\n  this.txtName = new System.Windows.Forms.TextBox();\n  this.btnSave = new System.Windows.Forms.Button();\n  this.btnSave.Text = "Save";\n  this.btnSave.Enabled = false;\n }\n private System.Windows.Forms.TextBox txtName;\n private System.Windows.Forms.Button btnSave;\n}\n`, ctx);
  assert.equal(wf.screens[0]!.framework, 'winforms');
  assert.equal(field(wf, 'btnSave')!.label, 'Save');
  assert.ok(wf.domToggles.some((t) => t.domId === 'btnSave' && t.condition.effect === 'disabled'));
  const api = await parseFile('Controllers/OrdersController.cs', `[ApiController]\n[Route("api/[controller]")]\npublic class OrdersController : ControllerBase {\n  [HttpGet("{id}")] public IActionResult Get(int id) => Ok();\n  [HttpPost] public IActionResult Create() => Ok();\n}\n`, ctx);
  assert.deepEqual(routes(api).sort(), ['GET /api/Orders/{id} OrdersController.Get', 'POST /api/Orders OrdersController.Create']);
});

test('XAML: WPF binding/converter/trigger rules; MAUI IsVisible/IsEnabled', async () => {
  const w = await parseFile('Views/Login.xaml', `<Window x:Class="App.Views.LoginWindow" xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation" xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml">
  <StackPanel Visibility="{Binding IsLoggedOut, Converter={StaticResource BoolToVisibility}}">
    <TextBox x:Name="User" Text="{Binding UserName}" />
    <Button Content="Login" Command="{Binding LoginCommand}" IsEnabled="{Binding CanLogin}">
      <Button.Style><Style TargetType="Button"><Style.Triggers><DataTrigger Binding="{Binding IsBusy}" Value="True"><Setter Property="Visibility" Value="Collapsed"/></DataTrigger></Style.Triggers></Style></Button.Style>
    </Button>
  </StackPanel></Window>`, ctx);
  const s = w.screens[0]!;
  assert.deepEqual([s.name, s.framework, s.screenKind], ['LoginWindow', 'wpf', 'window']);
  assert.equal(field(w, 'User')!.binding, 'Text=UserName');
  assert.deepEqual(rules(field(w, 'LoginCommand')), ['enabled:CanLogin', 'hidden:IsBusy == True', 'shown:IsLoggedOut (via BoolToVisibility)']);
  const m = await parseFile('Pages/Main.xaml', `<ContentPage xmlns="http://schemas.microsoft.com/dotnet/2021/maui" xmlns:x="http://schemas.microsoft.com/winfx/2009/xaml" x:Class="M.MainPage"><Entry x:Name="Email" Placeholder="Email" IsVisible="{Binding ShowEmail}" IsEnabled="False"/></ContentPage>`, ctx);
  assert.deepEqual([m.screens[0]!.framework, m.screens[0]!.platform], ['maui', 'mobile']);
  assert.deepEqual(rules(field(m, 'Email')), ['disabled:true', 'shown:ShowEmail']);
});

test('Blazor .razor (@if, disabled=@x, @bind, @code) and Razor Pages .cshtml (asp-for)', async () => {
  const b = await parseFile('Pages/Counter.razor', `@page "/counter"\n<EditForm Model="m">\n@if (showName) {\n  <InputText @bind-Value="m.Name" disabled="@isLocked" />\n} else {\n  <button class="btn" @onclick="Go">Go</button>\n}\n</EditForm>\n@code {\n  private bool showName;\n  private void Go() { }\n}\n`, ctx);
  const s = b.screens[0]!;
  assert.deepEqual([s.framework, s.route], ['blazor', '/counter']);
  assert.deepEqual(rules(field(b, 'm.Name')), ['disabled:isLocked', 'shown:showName']);
  assert.deepEqual(rules(field(b, 'Go')), ['shown:!showName']);
  assert.equal(sym(b, 'Counter.Go')?.startLine, 11);
  const p = await parseFile('Pages/Account/Login.cshtml', `@page\n<form method="post"><label asp-for="Input.Email">Email</label><input asp-for="Input.Email" class="form-control" />\n@if (Model.ShowRemember) { <input asp-for="Input.RememberMe" type="checkbox" /> }</form>`, ctx);
  assert.equal(p.screens[0]!.framework, 'razor-pages');
  assert.equal(field(p, 'Input.Email')!.label, 'Email');
  assert.deepEqual(rules(field(p, 'Input.RememberMe')), ['shown:Model.ShowRemember']);
});

test('Java: Spring routes, Swing, JavaFX FXML + controller toggles, Android layout + code toggles', async () => {
  const sp = await parseFile('src/main/java/OwnerController.java', `@Controller\n@RequestMapping("/owners")\nclass OwnerController {\n  @GetMapping("/{id}") public String show() { return "x"; }\n  @PostMapping({"/new", "/create"}) public String create() { return "x"; }\n}\n`, ctx);
  assert.deepEqual(routes(sp).sort(), ['GET /owners/{id} OwnerController.show', 'POST /owners/create OwnerController.create', 'POST /owners/new OwnerController.create']);
  const sw = await parseFile('src/Login.java', `import javax.swing.*;\npublic class Login extends JFrame {\n  private JTextField user = new JTextField(20);\n  private JButton ok;\n  Login() { ok = new JButton("OK"); ok.setEnabled(false); }\n  void check() { if (user.getText().length() > 0) ok.setEnabled(true); }\n}\n`, ctx);
  assert.equal(sw.screens[0]!.framework, 'swing');
  assert.equal(field(sw, 'ok')!.label, 'OK');
  assert.ok(sw.domToggles.some((t) => t.domId === 'ok' && t.condition.effect === 'enabled' && t.condition.expression === 'user.getText().length() > 0'));
  const fx = await parseFile('src/main/resources/login.fxml', `<?xml version="1.0"?><?import javafx.scene.control.*?><VBox xmlns:fx="http://javafx.com/fxml" fx:controller="app.LoginController"><TextField fx:id="email" promptText="Email"/><Button fx:id="submit" text="Sign in" disable="\${!terms.selected}"/></VBox>`, ctx);
  assert.deepEqual([fx.screens[0]!.name, fx.screens[0]!.framework], ['Login', 'javafx']);
  assert.deepEqual(rules(field(fx, 'submit')), ['disabled:!terms.selected']);
  const fxc = await parseFile('src/main/java/app/LoginController.java', `public class LoginController { @FXML TextField email; @FXML Button submit;\n  void init() { submit.disableProperty().bind(email.textProperty().isEmpty()); } }`, ctx);
  assert.ok(fxc.domToggles.some((t) => t.domId === 'submit' && t.condition.effect === 'disabled'));
  const al = await parseFile('app/src/main/res/layout/activity_login.xml', `<LinearLayout xmlns:android="http://schemas.android.com/apk/res/android"><com.google.android.material.textfield.TextInputLayout android:hint="@string/email"><com.google.android.material.textfield.TextInputEditText android:id="@+id/email"/></com.google.android.material.textfield.TextInputLayout><Button android:id="@+id/login" android:text="@string/login" android:enabled="false"/><ProgressBar android:id="@+id/loading" android:visibility="gone"/></LinearLayout>`, ctx);
  assert.deepEqual([al.screens[0]!.name, al.screens[0]!.screenKind], ['activity_login', 'screen']);
  assert.equal(field(al, 'email')!.label, '@string/email');
  assert.deepEqual(rules(field(al, 'login')), ['disabled:true']);
  const act = await parseFile('app/src/main/java/LoginActivity.java', `public class LoginActivity extends Activity { void onCreate() { Button b = findViewById(R.id.login); if (form.isValid()) { b.setEnabled(true); } binding.loading.setVisibility(busy ? View.VISIBLE : View.GONE); } }`, ctx);
  assert.deepEqual(act.domToggles.map((t) => `${t.domId}:${t.condition.effect}:${t.condition.expression}`).sort(), ['loading:shown:busy', 'login:enabled:form.isValid()']);
});

test('JSP/JSTL + Spring form tags; Thymeleaf th:if/th:field', async () => {
  const j = await parseFile('WEB-INF/jsp/owners/createOrUpdateOwnerForm.jsp', `<%@ taglib prefix="form" uri="http://www.springframework.org/tags/form" %>\n<form:form modelAttribute="owner"><form:input path="firstName"/>\n<c:if test="\${owner['new']}"><button type="submit">Add Owner</button></c:if>\n<c:choose><c:when test="\${!owner.active}"><form:input path="reason" disabled="true"/></c:when></c:choose></form:form>`, ctx);
  assert.equal(field(j, 'firstName')?.control, 'form:input');
  assert.deepEqual(rules(field(j, 'Add Owner')), ["shown:owner['new']"]);
  assert.deepEqual(rules(field(j, 'reason')), ['disabled:true', 'shown:!owner.active']);
  const t = await parseFile('templates/owners/form.html', `<html xmlns:th="http://www.thymeleaf.org"><body><form th:object="\${owner}"><input th:field="*{lastName}"/><div th:unless="\${owner.isNew()}"><input th:field="*{telephone}" th:disabled="\${locked}"/></div></form></body></html>`, ctx);
  assert.equal(t.screens[0]!.framework, 'thymeleaf');
  assert.equal(field(t, 'lastName')?.binding, 'lastName');
  assert.deepEqual(rules(field(t, 'telephone')), ['disabled:locked', 'shown:!owner.isNew()']);
});

test('Angular (@if, *ngIf, [disabled]); Svelte ({#if}, disabled={x}, bind:value); Node routes', async () => {
  const a = await parseFile('src/app/auth/auth.component.html', `<form [formGroup]="authForm">\n@if (authType === 'register') {\n  <input formControlName="username" placeholder="Username" />\n} @else {\n  <a>Need an account?</a>\n}\n<input formControlName="email" [disabled]="isSubmitting" *ngIf="showEmail" />\n</form>`, ctx);
  assert.equal(a.screens[0]!.framework, 'angular');
  assert.deepEqual(rules(field(a, 'username')), ["shown:authType === 'register'"]);
  assert.deepEqual(rules(field(a, 'email')), ['disabled:isSubmitting', 'shown:showEmail']);
  const s = await parseFile('src/routes/login/+page.svelte', `<script lang="ts">\n  let email = '';\n  export function submit() {}\n</script>\n{#if !user}\n  <input bind:value={email} placeholder="Email" />\n  <button disabled={!email}>Sign in</button>\n{:else}\n  <p>hi</p>\n{/if}\n`, ctx);
  assert.deepEqual([s.screens[0]!.framework, s.screens[0]!.route], ['svelte', '/login']);
  assert.deepEqual(rules(field(s, 'email')), ['shown:!user']);
  assert.deepEqual(rules(field(s, 'Sign in')), ['disabled:!email', 'shown:!user']);
  assert.equal(f2(s), 'submit');
  const ex = await parseFile('src/routes.js', `const express = require('express');\nconst router = express.Router();\nrouter.get('/api/articles/:slug', auth.optional, getArticle);\nrouter.route('/api/user').get(auth.required, me).put(update);\n`, ctx);
  assert.deepEqual(routes(ex).sort(), ['GET /api/articles/:slug getArticle', 'GET /api/user me', 'PUT /api/user update']);
  const fa = await parseFile('src/server.ts', `import Fastify from 'fastify';\nconst app = Fastify();\napp.post('/login', async () => {});\napp.route({ method: ['GET', 'HEAD'], url: '/health', handler: health });\n`, ctx);
  assert.deepEqual(routes(fa).sort(), ['GET /health health', 'HEAD /health health', 'POST /login inline']);
  const ne = await parseFile('src/article/article.controller.ts', `import { Controller, Get, Post } from '@nestjs/common';\n@Controller('articles')\nexport class ArticleController {\n  @Get(':slug') findOne() {}\n  @Post() create() {}\n}\n`, ctx);
  assert.deepEqual(routes(ne).sort(), ['GET /articles/:slug ArticleController.findOne', 'POST /articles ArticleController.create']);
});
const f2 = (f: FileFacts) => f.symbols.find((s) => s.kind === 'function' && s.flavor !== 'route')?.name;

test('Slim and HAML: translated line-for-line to ERB; form helpers, if/else by indentation, tag attributes', async () => {
  const s = await parseFile('app/views/repos/new.html.slim', `- if user_signed_in?\n  = form_tag repos_path do\n    => text_field_tag :url, @full_name, placeholder: 'repo url'\n    input#token type="text" name="token" required=true disabled=locked?\n- else\n  p Log in first\n  = text_field_tag :guest\n`, ctx);
  assert.equal(s.screens[0]!.framework, 'rails-slim');
  assert.equal(s.screens[0]!.name, 'repos/new');
  assert.deepEqual(rules(field(s, 'url')), ['shown:user_signed_in?']);
  assert.equal(field(s, 'url')!.line, 3);
  assert.ok(rules(field(s, 'token')).includes('required:true'));
  assert.deepEqual(rules(field(s, 'guest')), ['shown:!user_signed_in?']);
  const h = await parseFile('app/views/users/edit.html.haml', `= form_for @user do |f|\n  - if current_user.admin?\n    = f.text_field :role, disabled: @user == current_user\n  - else\n    %p Not admin\n  %input#nick{type: "text", name: "nick", required: true}\n  = f.submit "Save"\n`, ctx);
  assert.equal(h.screens[0]!.framework, 'rails-haml');
  assert.deepEqual(rules(field(h, 'role')), ['disabled:@user == current_user', 'shown:current_user.admin?']);
  assert.deepEqual(rules(field(h, 'nick')), ['required:true']);
  assert.equal(field(h, 'nick')!.line, 6);
});

test('Razor: C# comparisons in markup (`row < Model`) parse instead of crashing the HTML grammar', async () => {
  const f = await parseFile('Views/Manage/Codes.cshtml', `@model CodesViewModel\n<div>\n  @for (var row = 0; row < Model.Codes.Length; row += 2)\n  {\n    <code>@Model.Codes[row]</code><text>&nbsp;</text>\n  }\n  <input asp-for="Name" required />\n</div>\n`, ctx);
  assert.ok(field(f, 'Name'));
});

test('Code toggles on a loop variable or parameter name no particular widget', async () => {
  const f = await parseFile('app/search.py', `from PyQt5.QtWidgets import QWidget, QLineEdit\nclass W(QWidget):\n    def __init__(self):\n        super().__init__()\n        self.search = QLineEdit()\n        self.widget = QLineEdit()\n    def update_display(self, text):\n        for widget in self.widgets:\n            widget.setVisible(widget.name.startswith(text))\n    def toggle(self, on):\n        self.search.setEnabled(on)\n`, ctx);
  const toggles = (f.domToggles ?? []).map((t) => `${t.domId} ${t.condition.effect}:${t.condition.expression}`);
  assert.deepEqual(toggles, ['search enabled:on']);
});

test('Switch/case visibility: Thymeleaf th:switch/th:case and Angular [ngSwitch]/*ngSwitchCase', async () => {
  const t = await parseFile('src/main/resources/templates/fragments/inputField.html', `<html xmlns:th="https://www.thymeleaf.org"><body><div th:switch="\${type}">\n  <input th:case="'text'" name="a" type="text" th:field="*{name}" />\n  <input th:case="*" name="b" type="date" />\n</div></body></html>\n`, ctx);
  assert.deepEqual(rules(field(t, 'a')), ["shown:type == 'text'"]);
  assert.deepEqual(rules(field(t, 'b')), ['shown:type matches no other case']);
  const g = await parseFile('src/app/pay.component.html', `<div [ngSwitch]="method">\n  <input *ngSwitchCase="'card'" name="card">\n  <input *ngSwitchDefault name="iban">\n</div>\n`, ctx);
  assert.deepEqual(rules(field(g, 'card')), ["shown:method == 'card'"]);
  assert.deepEqual(rules(field(g, 'iban')), ['shown:method matches no other case']);
});
